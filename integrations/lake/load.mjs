#!/usr/bin/env node
// Load enriched records into ONE tenant's lake.
//
//   node lake/load.mjs --tenant <slug> --file records.jsonl          count only, nothing is written
//   node lake/load.mjs --tenant <slug> --file records.jsonl --go     load
//
// The tenant's database address is read from the environment variable named in its tenant file
// (lake.urlEnv), or LAKE_URL_<SLUG> when there is no tenant file.
//
// Rules, each enforced twice (here, and again by the database):
//   - a record tagged for another tenant is refused, counted, and never sent to the database
//   - the same record loaded twice changes nothing
//   - a record that changed is stored as a new version beside the old one, never over it
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertSlug, envSuffix, parseArgs, sha256, stableJson } from "../lib/util.mjs";
import { loadTenant, tenantFile } from "../lib/tenant.mjs";
import { validateRecord } from "../estate/record.mjs";
import { jsonLit, lit, psql } from "./psql.mjs";

/** Sort records into the ones that may be loaded and the ones refused, with the reason. Pure. */
export function prepareLoad({ slug, records }) {
  assertSlug(slug);
  const accepted = [];
  const refused = [];
  const seen = new Set();
  records.forEach((record, index) => {
    if (!record || typeof record !== "object") return refused.push({ index, why: "not a record" });
    if (record.__unreadable) return refused.push({ index, why: `line ${record.line} is not JSON` });
    if (record.tenant !== slug) return refused.push({ index, record_id: record.record_id ?? null, why: `tagged for tenant "${record.tenant}", not "${slug}"` });
    const errors = validateRecord(record);
    if (errors.length) return refused.push({ index, record_id: record.record_id ?? null, why: errors.join("; ") });
    const content_sha256 = sha256(stableJson(record));
    const key = `${record.record_id}|${content_sha256}`;
    if (seen.has(key)) return; // the same line twice in one file
    seen.add(key);
    accepted.push({ record_id: record.record_id, content_sha256, bbl: record.property?.bbl ?? null, address: record.property?.address ?? record.input?.address ?? null, record, flags: record.flags ?? [] });
  });
  return { accepted, refused };
}

/** The SQL for one load. One statement, so it is all or nothing. */
export function loadSql({ slug, accepted, refusedCount, fileSha, rowsIn }) {
  const t = lit(assertSlug(slug));
  const guard = `do $guard$ begin
    if (select tenant from atlas.tenant) is distinct from ${t} then
      raise exception 'this lake does not belong to tenant %', ${t};
    end if;
  end $guard$;`;
  const log = (newRows) =>
    `insert into atlas.load_log (tenant, file_sha256, rows_in, rows_new, rows_refused)
     select ${t}, ${lit(fileSha)}, ${Number(rowsIn)}, ${newRows}, ${Number(refusedCount)} returning rows_new;`;
  if (!accepted.length) return `${guard}\n${log("0")}`;
  const values = accepted
    .map((a) => `(${lit(a.record_id)}, ${lit(a.content_sha256)}, ${a.bbl === null ? "null" : lit(a.bbl)}, ${a.address === null ? "null" : lit(a.address)}, ${jsonLit(a.record)}, ${jsonLit(a.flags)})`)
    .join(",\n");
  return `${guard}
with v (record_id, content_sha256, bbl, address, record, flags) as (values
${values}
), ins as (
  insert into atlas.estate_records (record_id, content_sha256, tenant, bbl, address, record, flags)
  select record_id, content_sha256, ${t}, bbl, address, record, flags from v
  on conflict do nothing
  returning 1
)
${log("(select count(*) from ins)")}`;
}

/** @returns {{ rows_in: number, rows_new: number, rows_refused: number, refused: object[] }} */
export function load({ url, slug, records, fileSha = sha256(stableJson(records)), run = psql }) {
  const { accepted, refused } = prepareLoad({ slug, records });
  const res = run(url, loadSql({ slug, accepted, refusedCount: refused.length, fileSha, rowsIn: records.length }));
  return { rows_in: records.length, rows_new: Number(res.out.split("\n").at(-1)), rows_refused: refused.length, refused };
}

export function readJsonl(file) {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        return { __unreadable: true, line: i + 1 };
      }
    });
}

export function lakeUrl(slug, env = process.env) {
  const name = existsSync(tenantFile(slug, env)) ? (loadTenant(slug, env).lake?.urlEnv ?? `LAKE_URL_${envSuffix(slug)}`) : `LAKE_URL_${envSuffix(slug)}`;
  const url = env[name];
  if (!url) throw new Error(`the environment variable ${name} is not set (the database address for tenant ${slug})`);
  return url;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flags = parseArgs(process.argv.slice(2));
  try {
    const slug = assertSlug(flags.tenant);
    if (!flags.file) throw new Error("name the file: --file records.jsonl (one record per line)");
    const records = readJsonl(flags.file);
    if (!flags.go) {
      const { accepted, refused } = prepareLoad({ slug, records });
      console.log(JSON.stringify({ dry_run: true, tenant: slug, rows_in: records.length, would_load: accepted.length, refused }, null, 2));
    } else {
      // An onboarded tenant gets no lead until its wall is proven.
      if (existsSync(tenantFile(slug)) && loadTenant(slug).lake?.isolationProof?.ok !== true) {
        throw new Error(`tenant ${slug} has no passing wall proof on file. Run: node lake/isolation.mjs --tenants ${slug},<another tenant>, then onboard again with --go to record it.`);
      }
      console.log(JSON.stringify({ tenant: slug, ...load({ url: lakeUrl(slug), slug, records, fileSha: sha256(readFileSync(flags.file, "utf8")) }) }, null, 2));
    }
  } catch (err) {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  }
}
