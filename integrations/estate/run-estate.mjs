#!/usr/bin/env node
// One estate, end to end, as far as the inputs on hand allow. A stage with no input says
// "waiting" and names what it needs. Nothing is sent, traced or bought from here.
//
//   node estate/run-estate.mjs --tenant <slug> --address "<street address>" [--borough Queens] [--zip 11102]
//        [--decedent "First Last"] [--claims '{"freeAndClear":true}']
//        [--surrogate filled-worklist.csv --ref <row ref>]     the court file, after the manual step
//        [--trace trace.json]                                   a skip trace someone already ran
//        [--relatives relatives.json] [--friends friends.json]  names; friends = the connector's list
//        [--out record.json]
//
//   node estate/run-estate.mjs worklist --in names.csv --out worklist.csv
//        names.csv columns: name (or last, first), county, file_number (optional), ref (optional)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertSlug, parseArgs, parseCsv, toCsv } from "../lib/util.mjs";
import { loadTenant, tenantFile } from "../lib/tenant.mjs";
import { propertyRecord } from "./nyc.mjs";
import { WORKLIST_COLUMNS, readResults, worklist } from "./surrogate.mjs";
import { buildRecord } from "./record.mjs";

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));

export async function runEstate(flags, { env = process.env, fetchImpl } = {}) {
  const tenant = assertSlug(flags.tenant);
  if (!flags.address) throw new Error('give the address: --address "<street address>"');
  const outreach = existsSync(tenantFile(tenant, env)) ? (loadTenant(tenant, env).outreach ?? {}) : {};

  const input = { address: flags.address, borough: flags.borough ?? null, zip: flags.zip ? String(flags.zip) : null };
  const nyc = await propertyRecord(input, fetchImpl ? { fetchImpl } : undefined);

  let surrogate = null;
  if (flags.surrogate) {
    const rows = readResults(parseCsv(readFileSync(flags.surrogate, "utf8")));
    surrogate = flags.ref ? rows.find((r) => r.ref === String(flags.ref)) : rows.length === 1 ? rows[0] : null;
    if (!surrogate) throw new Error(flags.ref ? `no row with ref ${flags.ref} in ${flags.surrogate}` : `${flags.surrogate} has ${rows.length} rows: say which one with --ref`);
  }

  return buildRecord({
    tenant,
    input,
    nyc,
    decedent: flags.decedent,
    claims: flags.claims ? JSON.parse(flags.claims) : undefined,
    surrogate,
    trace: flags.trace ? readJson(flags.trace) : null,
    relatives: flags.relatives ? readJson(flags.relatives) : null,
    friendNames: flags.friends ? readJson(flags.friends) : null,
    outreach,
  });
}

export async function main(argv, env = process.env) {
  const flags = parseArgs(argv);
  if (flags._[0] === "worklist") {
    if (!flags.in || !flags.out) throw new Error("worklist --in names.csv --out worklist.csv");
    const { rows, skipped } = worklist(parseCsv(readFileSync(flags.in, "utf8")));
    writeFileSync(flags.out, toCsv(rows, WORKLIST_COLUMNS), "utf8");
    console.log(JSON.stringify({ wrote: flags.out, searches: rows.length, skipped }, null, 2));
    return;
  }
  if (!flags.tenant) throw new Error("every record belongs to a tenant: --tenant <slug>");
  const record = await runEstate(flags, { env });
  if (flags.out) {
    writeFileSync(flags.out, JSON.stringify(record, null, 2), "utf8");
    console.log(JSON.stringify({ wrote: flags.out, record_id: record.record_id, validated: record.validated, stages: record.stages, flags: record.flags.map((f) => f.code) }, null, 2));
  } else console.log(JSON.stringify(record, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  });
}
