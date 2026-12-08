#!/usr/bin/env node
// Squeeze the sponge: every asset becomes its full set of drafts, and nothing sits unused.
//
//   node content/squeeze.mjs --tenant <slug> --assets assets.csv [--made derivatives.csv] [--out plan.json]
//
// assets.csv       asset_id, tenant, type, title, pillar, location
//                  type:   podcast | video | document | space | image
//                  pillar: deal-story | owner-education | market-signal
// derivatives.csv  asset_id, kind, status          (what already exists; optional)
//
// It prints, per asset, which drafts exist and which are still to prepare, and lists the assets
// with nothing made from them. It prepares a plan. It never posts and never schedules: every
// item it lists is a draft, and the owner presses publish.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertSlug, bannedWordsIn, parseArgs, parseCsv } from "../lib/util.mjs";

export const MAP = JSON.parse(readFileSync(new URL("./map.json", import.meta.url), "utf8"));

/**
 * @param {{ tenant: string, assets: object[], made?: object[] }} p
 */
export function squeeze({ tenant, assets, made = [] }) {
  assertSlug(tenant);
  const mine = assets.filter((a) => a.tenant === tenant);
  const otherTenantRows = assets.length - mine.length;
  const have = new Map();
  for (const d of made) {
    if (!have.has(d.asset_id)) have.set(d.asset_id, new Set());
    have.get(d.asset_id).add(String(d.kind ?? "").trim().toLowerCase());
  }
  const problems = [];
  const items = mine.map((a) => {
    const type = String(a.type ?? "").trim().toLowerCase();
    const kinds = MAP.derivatives[type];
    if (!kinds) problems.push(`${a.asset_id}: unknown type "${a.type}" (use ${Object.keys(MAP.derivatives).join(", ")})`);
    const pillar = String(a.pillar ?? "").trim().toLowerCase();
    const day = MAP.pillars[pillar] ?? null;
    if (!day) problems.push(`${a.asset_id}: unknown pillar "${a.pillar}" (use ${Object.keys(MAP.pillars).join(", ")})`);
    const banned = bannedWordsIn(a.title);
    if (banned.length) problems.push(`${a.asset_id}: the title uses a word that is never used in copy: ${banned.join(", ")}`);
    const existing = have.get(a.asset_id) ?? new Set();
    const all = kinds ?? [];
    return {
      asset_id: a.asset_id,
      type,
      title: a.title ?? "",
      pillar: pillar || null,
      slot: day,
      made: all.filter((k) => existing.has(k)),
      to_prepare: all.filter((k) => !existing.has(k)).map((kind) => ({ kind, status: "draft", publish: "owner" })),
      unused: all.length > 0 && all.every((k) => !existing.has(k)),
    };
  });
  const possible = items.reduce((n, i) => n + i.made.length + i.to_prepare.length, 0);
  const done = items.reduce((n, i) => n + i.made.length, 0);
  return {
    tenant,
    rule: "Every item is a draft. Nothing is posted until the owner presses publish.",
    assets: items.length,
    other_tenant_rows_ignored: otherTenantRows,
    drafts_possible: possible,
    drafts_made: done,
    drafts_to_prepare: possible - done,
    unused_assets: items.filter((i) => i.unused).map((i) => i.asset_id),
    by_slot: Object.fromEntries(Object.values(MAP.pillars).map((day) => [day, items.filter((i) => i.slot === day).map((i) => i.asset_id)])),
    items,
    problems,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flags = parseArgs(process.argv.slice(2));
  try {
    if (!flags.tenant || !flags.assets) throw new Error("squeeze --tenant <slug> --assets assets.csv [--made derivatives.csv] [--out plan.json]");
    const plan = squeeze({ tenant: flags.tenant, assets: parseCsv(readFileSync(flags.assets, "utf8")), made: flags.made ? parseCsv(readFileSync(flags.made, "utf8")) : [] });
    if (flags.out) writeFileSync(flags.out, JSON.stringify(plan, null, 2), "utf8");
    const { items, ...summary } = plan;
    console.log(JSON.stringify(flags.out ? { wrote: flags.out, ...summary } : plan, null, 2));
  } catch (err) {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  }
}
