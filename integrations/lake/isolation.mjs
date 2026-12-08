#!/usr/bin/env node
// The tenant wall, proven on the real database rather than assumed.
//
//   node lake/isolation.mjs --tenants <slug-a>,<slug-b>[,<slug-c>...]
//
// Each tenant's database address comes from its environment variable (LAKE_URL_<SLUG>, or the
// name in its tenant file). Only the tenants' own logins are used: no admin login is needed.
// Nothing is left behind: the one write it attempts is expected to be refused and is rolled back.
//
// For every tenant:
//   - its lake is pinned to its own slug
//   - it holds zero rows tagged for anyone else
//   - a row tagged for another tenant cannot be stored in it
//   - its login cannot change or delete a stored record
// For every pair, both ways:
//   - one tenant's login cannot open the other tenant's database
import { pathToFileURL } from "node:url";
import { assertSlug, parseArgs } from "../lib/util.mjs";
import { lakeUrl } from "./load.mjs";
import { databaseOf, lit, psql, retarget } from "./psql.mjs";

const check = (name, pass, detail) => ({ check: name, pass: Boolean(pass), detail });

export function checkOwn({ slug, url }, { run = psql } = {}) {
  const t = lit(assertSlug(slug));
  const out = [];

  const pinned = run(url, `select tenant from atlas.tenant;`, { allowFail: true });
  out.push(check(`${slug}: lake is pinned to its own tenant`, pinned.ok && pinned.out === slug, pinned.ok ? `pinned to "${pinned.out}"` : pinned.err));

  const foreign = run(url, `select count(*) from atlas.estate_records where tenant <> ${t} or record ->> 'tenant' <> ${t};`, { allowFail: true });
  out.push(check(`${slug}: zero rows tagged for another tenant`, foreign.ok && foreign.out === "0", foreign.ok ? `${foreign.out} foreign rows` : foreign.err));

  const other = lit("another-tenant");
  const plant = run(
    url,
    `begin;
     insert into atlas.estate_records (record_id, content_sha256, tenant, record)
     values ('isolation-probe', 'probe', ${other}, jsonb_build_object('tenant', ${other}));
     rollback;`,
    { allowFail: true },
  );
  out.push(check(`${slug}: a row tagged for another tenant cannot be stored`, !plant.ok && /violates check constraint/i.test(plant.err), plant.ok ? "the database accepted it (rolled back)" : "refused by the database"));

  for (const [verb, sql] of [
    ["changed", `begin; update atlas.estate_records set tenant = tenant; rollback;`],
    ["deleted", `begin; delete from atlas.estate_records; rollback;`],
  ]) {
    const r = run(url, sql, { allowFail: true });
    out.push(check(`${slug}: stored records cannot be ${verb} by the tenant login`, !r.ok && /permission denied/i.test(r.err), r.ok ? "the database allowed it (rolled back)" : "permission denied"));
  }
  return out;
}

export function checkPair(a, b, { run = psql } = {}) {
  const out = [];
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    const r = run(retarget(from.url, { database: databaseOf(to.url) }), `select count(*) from atlas.estate_records;`, { allowFail: true });
    out.push(check(`${from.slug}'s login cannot open ${to.slug}'s database`, !r.ok, r.ok ? `it connected and read ${r.out} rows` : "connection refused"));
  }
  return out;
}

/** @param {{ slug: string, url: string }[]} tenants */
export function proveIsolation(tenants, opts) {
  const checks = [];
  for (const t of tenants) checks.push(...checkOwn(t, opts));
  for (let i = 0; i < tenants.length; i++) for (let j = i + 1; j < tenants.length; j++) checks.push(...checkPair(tenants[i], tenants[j], opts));
  return { ok: checks.length > 0 && checks.every((c) => c.pass), tenants: tenants.map((t) => t.slug), checks };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flags = parseArgs(process.argv.slice(2));
  try {
    const slugs = String(flags.tenants ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (slugs.length < 2) throw new Error("name at least two tenants: --tenants <slug-a>,<slug-b>");
    const result = proveIsolation(slugs.map((slug) => ({ slug: assertSlug(slug), url: lakeUrl(slug) })));
    for (const c of result.checks) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.check}  (${c.detail})`);
    console.log(result.ok ? "ISOLATION_OK" : "ISOLATION_FAILED");
    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  }
}
