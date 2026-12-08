#!/usr/bin/env node
// Onboard one new client, end to end, from one command. Everything is a variable: the same
// command installs any client. Nothing about any client lives in this repository.
//
//   node onboarding/onboard.mjs --tenant <slug> --workspace "<name>" --owner "<name>"
//        --capacity <agent|wholesaling|fix-and-flip|...> --lead-source <lake|reapi-block|tracerfy-list|csv>
//        --counties "<County>,<County>" --states <ST>[,<ST>]
//        [--sender <number>] [--social "instagram:<handle>,facebook:<page>"]
//        [--out <private folder>] [--go]
//
// Without --go it prints the plan and writes nothing.
// With --go it writes the tenant's files, and does the steps that cost nothing and reach no one:
//   - the tenant's walled lake, when PG_ADMIN_URL and LAKE_ROLE_PASSWORD are set
//   - the wall proof against every tenant already in the registry
//   - two Signal House reads, when the tenant's key variable is set
// It never buys, registers, traces, texts or posts. Those are listed in the runbook as the
// owner's presses.
//
// The runbook and the registry hold client names. They are written to a PRIVATE folder
// (--out, or NEXTIER_TENANTS_DIR, default integrations/tenants-local which git ignores).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSlug, digits, nowIso, parseArgs } from "../lib/util.mjs";
import { defaultEnvNames, tenantsDir } from "../lib/tenant.mjs";
import { lakeNames, provision as provisionLake } from "../lake/provision.mjs";
import { checkOwn, proveIsolation as proveWall } from "../lake/isolation.mjs";

export const CADENCE = [
  { day: "Monday", pillar: "deal story" },
  { day: "Wednesday", pillar: "owner education" },
  { day: "Friday", pillar: "market signal" },
];

export const LEAD_SOURCES = {
  lake: "our own data lake, sized for the tenant's counties",
  "reapi-block": "a Real Estate API property-ID block, tracked daily for changes",
  "tracerfy-list": "a Tracerfy list",
  csv: "the client's own file",
};

/** Check the answers and shape the tenant file. Pure. */
export function buildTenant(input) {
  const problems = [];
  let slug = input.tenant;
  try {
    assertSlug(slug);
  } catch (e) {
    problems.push(e.message);
    slug = null;
  }
  const need = (key, label) => {
    const v = String(input[key] ?? "").trim();
    if (!v) problems.push(`${label} is missing (--${key})`);
    return v;
  };
  const workspace = need("workspace", "the workspace name");
  const owner = need("owner", "the owner");
  const capacity = need("capacity", "the capacity");
  if (capacity && !/^[a-z][a-z-]{1,30}$/.test(capacity)) problems.push("capacity is one lowercase word, hyphens allowed (agent, wholesaling, fix-and-flip)");
  const leadSource = need("lead-source", "the lead source");
  if (leadSource && !LEAD_SOURCES[leadSource]) problems.push(`lead source must be one of: ${Object.keys(LEAD_SOURCES).join(", ")}`);
  const list = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const counties = list(input.counties);
  const states = list(input.states).map((s) => s.toUpperCase());
  if (!counties.length) problems.push("name at least one county (--counties)");
  if (!states.length || states.some((s) => !/^[A-Z]{2}$/.test(s))) problems.push("name the state(s) as two letters (--states NY)");
  const sender = input.sender ? digits(input.sender) : "";
  if (input.sender && (sender.length < 10 || sender.length > 15)) problems.push("the sender number is 10 to 15 digits");
  const social = list(input.social).map((s) => {
    const [platform, ...rest] = s.split(":");
    const handle = rest.join(":").trim();
    if (!["instagram", "facebook"].includes(platform) || !handle) problems.push(`social accounts are written instagram:<handle> or facebook:<page> (got "${s}")`);
    return { platform, handle };
  });
  if (problems.length || !slug) return { tenant: null, problems };

  const names = defaultEnvNames(slug);
  const lake = lakeNames(slug);
  return {
    problems,
    tenant: {
      tenant: slug,
      workspace,
      owner,
      capacity,
      leadSource,
      enrichment: { counties, states },
      signalhouse: { keyEnv: names.signalhouseKeyEnv, groupId: "", subgroupId: "", campaignId: "", senderNumbers: sender ? [sender] : [], sends: "off" },
      lake: { database: lake.database, role: lake.role, urlEnv: names.lakeUrlEnv, isolationProof: null },
      outreach: { opener: "", senderName: "", company: workspace },
      social: { accounts: social, cadence: CADENCE, publish: "owner" },
      onboarded: null,
    },
  };
}

/** What Atlas may do for this tenant, and only this tenant. */
export function atlasRules(tenant) {
  return {
    tenant: tenant.tenant,
    scope: "This tenant only. Nothing of this tenant's appears in another tenant's queries, lists or reports, and nothing of another tenant's appears here.",
    approval: "Atlas prepares. The owner approves before anything is sent, posted or paid for.",
    triage: { tag_every_item: tenant.tenant },
    enrichment: { counties: tenant.enrichment.counties, states: tenant.enrichment.states, relatives: 'Mark each relative "Facebook friend match" or "not found in friends". The connector sees friends only: never claim a full search.', mismatches: "Flag them. Never overwrite a source value." },
    content: {
      accounts: tenant.social.accounts,
      cadence: CADENCE,
      status: "Every post is prepared and scheduled as a draft. Nothing goes live until the owner presses publish.",
      hand_raises: "Every comment or message that raises a hand is caught the same hour and put in front of the owner with a drafted reply. If a channel cannot be read, say so: never report it as quiet.",
      banned_words: ["free"],
      squeeze: "Every asset becomes its full set of drafts (see content/map.json). An asset with no drafts is reported as unused.",
    },
    never: ["send a text, post, or spend money without the owner's approval", "pick who gets contacted", "report a channel that cannot be read as having no activity"],
  };
}

const state = (ok, waiting) => (ok === true ? "done" : ok === false ? "FAILED" : `waiting: ${waiting}`);

export function steps(tenant, results = {}) {
  const t = tenant.tenant;
  const sh = tenant.signalhouse;
  return [
    { step: "Confirm the answers with the owner: workspace name, capacity, lead source, counties and states, sender number, social accounts", who: "Atlas asks, owner approves", cost: "none", state: state(true), command: "" },
    { step: "Tenant record and tag", who: "this command", cost: "none", state: state(results.files), command: `node onboarding/onboard.mjs --tenant ${t} ... --go` },
    { step: "The tenant's lake: a copy of the master cut to its counties (your lake tooling), then its walled schema and login", who: "this command", cost: "none", state: state(results.lake?.ok, "PG_ADMIN_URL and LAKE_ROLE_PASSWORD are not set"), command: `node lake/provision.mjs --tenant ${t} --go` },
    { step: "Prove the wall BEFORE the first lead is loaded", who: "this command", cost: "none", state: state(results.proof?.ok, results.proof?.reason ?? "the lake is not provisioned yet"), command: `node lake/isolation.mjs --tenants ${t},<another tenant>` },
    { step: "Signal House on the tenant's OWN account: its key goes in the secret store, then two reads", who: "owner supplies the key", cost: "none", state: state(results.signalhouse?.ok, `the key is not in ${sh.keyEnv}`), command: `node signalhouse/cli.mjs verify --tenant ${t}` },
    { step: "Signal House registration: subgroup, brand, numbers, campaign", who: "owner's press, one at a time", cost: "the account's own prices: read get_fee_schedule first", state: "waiting: owner", command: `node signalhouse/cli.mjs call <tool> --tenant ${t}  (then confirm)` },
    { step: `Build the list from: ${LEAD_SOURCES[tenant.leadSource]}`, who: "owner approves the size", cost: "none from the lake; a provider list is priced by the provider", state: "waiting: owner", command: "" },
    { step: "Enrich: public record, then the court file (manual read), then load into the tenant's lake", who: "Atlas, owner approves", cost: "none", state: "waiting: list", command: `node estate/run-estate.mjs --tenant ${t} --address "<address>"  ->  node lake/load.mjs --tenant ${t} --file records.jsonl --go` },
    { step: "Skip trace on the tenant's own key", who: "owner's press", cost: "per hit: read the balance and the price before the press", state: "waiting: owner", command: "" },
    { step: "First text: a draft per record. Approved and sent from the workspace, never from here", who: "owner's press", cost: "per segment", state: "waiting: owner", command: "" },
    { step: "Register the tenant with Atlas: hand it atlas-rules.json", who: "owner", cost: "none", state: state(results.files), command: "" },
    { step: `Social: link ${tenant.social.accounts.length ? tenant.social.accounts.map((a) => `${a.platform} ${a.handle}`).join(", ") : "the accounts"}; drafts on ${CADENCE.map((c) => c.day).join(", ")}`, who: "Atlas drafts, owner publishes", cost: "none", state: "waiting: owner", command: `node content/squeeze.mjs --tenant ${t} --assets assets.csv` },
  ].map((s, i) => ({ n: i + 1, ...s }));
}

export function runbook(tenant, stepList, proof) {
  const t = tenant;
  const row = (cells) => `| ${cells.map((c) => String(c ?? "").replace(/\|/g, "\\|")).join(" | ")} |`;
  return [
    `# ${t.workspace}: onboarding runbook`,
    "",
    `Tenant \`${t.tenant}\` · owner ${t.owner} · capacity ${t.capacity} · onboarded ${t.onboarded?.slice(0, 10) ?? "not yet"}`,
    "",
    "This page names a client. Keep it in the private folder it was written to.",
    "",
    "## What was chosen",
    "",
    row(["", ""]),
    row(["---", "---"]),
    row(["Lead source", LEAD_SOURCES[t.leadSource]]),
    row(["Counties", t.enrichment.counties.join(", ")]),
    row(["States", t.enrichment.states.join(", ")]),
    row(["Lake", `database \`${t.lake.database}\`, login \`${t.lake.role}\`, address in \`${t.lake.urlEnv}\``]),
    row(["Signal House", `the tenant's own account, key in \`${t.signalhouse.keyEnv}\`${t.signalhouse.groupId ? `, group ${t.signalhouse.groupId}` : ""}`]),
    row(["Sender number", t.signalhouse.senderNumbers.join(", ") || "not chosen yet"]),
    row(["Social", t.social.accounts.map((a) => `${a.platform} ${a.handle}`).join(", ") || "not linked yet"]),
    "",
    "## Steps",
    "",
    row(["#", "Step", "Who", "Cost", "State", "Command"]),
    row(["---", "---", "---", "---", "---", "---"]),
    ...stepList.map((s) => row([s.n, s.step, s.who, s.cost, s.state, s.command ? `\`${s.command}\`` : ""])),
    "",
    "## The wall",
    "",
    proof?.ok === true
      ? `Proven ${proof.at?.slice(0, 10)}: ${proof.checks} checks passed${proof.against?.length ? ` against ${proof.against.join(", ")}` : " (own lake only: no other tenant to check against yet)"}. Zero cross-tenant rows.`
      : proof?.ok === false
        ? `FAILED ${proof.at?.slice(0, 10)}: ${proof.failed?.join("; ")}. Load nothing until this passes.`
        : `Not proven yet (${proof?.reason ?? "the lake is not provisioned"}). \`lake/load.mjs\` refuses to load this tenant until it is.`,
    "",
    "## Switches (all off as installed)",
    "",
    row(["Switch", "Where", "Turns on"]),
    row(["---", "---", "---"]),
    row(["`SIGNALHOUSE_WRITES=on`", "environment", "asking for a Signal House change. Each one still needs its own approval."]),
    row(['`signalhouse.sends: "on"`', "this tenant's file", "a single approved text from the command line. One recipient per call."]),
    row(["`SIGNALHOUSE_ALLOW_AUTOPILOT=on`", "environment", "an AI agent that texts with nobody approving. Leave it off."]),
    "",
    "## Social",
    "",
    ...CADENCE.map((c) => `- ${c.day}: ${c.pillar}`),
    "- Every post is a draft until the owner presses publish.",
    "- A hand raise in comments or messages reaches the owner the same hour, with a drafted reply.",
    "- A channel that cannot be read is reported as unread, never as quiet.",
    "",
  ].join("\n");
}

export const registryLine = (t) => ({ tenant: t.tenant, owner: t.owner, capacity: t.capacity, lake_id: t.lake.database, signalhouse_group: t.signalhouse.groupId || null, onboarded: t.onboarded?.slice(0, 10) ?? null });

export function readRegistry(outDir) {
  const file = join(outDir, "registry.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/**
 * @param {{ input: object, outDir: string, go: boolean, env: object, deps?: object, now?: string }} p
 */
export async function onboard({ input, outDir, go, env, deps = {}, now = nowIso() }) {
  const { tenant, problems } = buildTenant(input);
  if (problems.length) return { ok: false, problems };

  const registry = readRegistry(outDir);
  const prior = registry.find((r) => r.tenant === tenant.tenant);
  if (prior && prior.owner !== tenant.owner) return { ok: false, problems: [`the slug "${tenant.tenant}" already belongs to another owner in the registry: pick another slug`] };

  if (!go) return { ok: true, dry_run: true, tenant: tenant.tenant, would_write: join(outDir, tenant.tenant), steps: steps(tenant) };

  tenant.onboarded = prior?.onboarded ?? now;
  const results = { files: true };

  // The lake and the wall.
  if (env.PG_ADMIN_URL && env.LAKE_ROLE_PASSWORD) {
    try {
      const made = (deps.provision ?? provisionLake)({ adminUrl: env.PG_ADMIN_URL, slug: tenant.tenant, password: env.LAKE_ROLE_PASSWORD });
      results.lake = { ok: true, created: made.created };
      const others = registry.filter((r) => r.tenant !== tenant.tenant && env[defaultEnvNames(r.tenant).lakeUrlEnv]).map((r) => ({ slug: r.tenant, url: env[defaultEnvNames(r.tenant).lakeUrlEnv] }));
      const me = { slug: tenant.tenant, url: made.url };
      const proof = others.length ? (deps.proveIsolation ?? proveWall)([me, ...others]) : { checks: (deps.checkOwn ?? checkOwn)(me) };
      const failed = proof.checks.filter((c) => !c.pass).map((c) => c.check);
      const unchecked = registry.filter((r) => r.tenant !== tenant.tenant && !others.some((o) => o.slug === r.tenant)).map((r) => r.tenant);
      tenant.lake.isolationProof = { ok: failed.length === 0, at: now, checks: proof.checks.length, against: others.map((o) => o.slug), not_checked_against: unchecked, failed };
      results.proof = tenant.lake.isolationProof;
    } catch (err) {
      results.lake = { ok: false, error: err?.message ?? String(err) };
      results.proof = { reason: "the lake could not be provisioned" };
    }
  } else {
    results.proof = { reason: "the lake is not provisioned yet" };
  }

  // Signal House: reads only.
  if (env[tenant.signalhouse.keyEnv] && deps.verifySignalhouse) {
    try {
      const r = await deps.verifySignalhouse(tenant, env);
      results.signalhouse = { ok: r.ok, numbers: r.numbers?.count ?? null };
      if (r.groupId) tenant.signalhouse.groupId = r.groupId;
    } catch (err) {
      results.signalhouse = { ok: false, error: err?.message ?? String(err) };
    }
  }

  const dir = join(outDir, tenant.tenant);
  mkdirSync(dir, { recursive: true });
  const stepList = steps(tenant, results);
  writeFileSync(join(dir, "tenant.json"), JSON.stringify(tenant, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "atlas-rules.json"), JSON.stringify(atlasRules(tenant), null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "RUNBOOK.md"), runbook(tenant, stepList, tenant.lake.isolationProof ?? results.proof), "utf8");
  const next = [...registry.filter((r) => r.tenant !== tenant.tenant), registryLine(tenant)];
  writeFileSync(join(outDir, "registry.jsonl"), next.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  return { ok: results.lake?.ok !== false && results.proof?.ok !== false, tenant: tenant.tenant, wrote: dir, results, steps: stepList };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flags = parseArgs(process.argv.slice(2));
  const outDir = flags.out ? String(flags.out) : tenantsDir(process.env);
  const verifySignalhouse = async (tenant, env) => {
    const { McpClient } = await import("../signalhouse/mcp-client.mjs");
    const { verify } = await import("../signalhouse/actions.mjs");
    const client = new McpClient({ token: env[tenant.signalhouse.keyEnv] });
    await client.init();
    return verify({ tenant, client });
  };
  onboard({ input: flags, outDir, go: Boolean(flags.go), env: process.env, deps: { verifySignalhouse } })
    .then((r) => {
      if (!r.ok && r.problems) console.error(["Not onboarded:", ...r.problems.map((p) => `  - ${p}`)].join("\n"));
      else {
        console.log(r.dry_run ? `DRY RUN. Nothing is written. With --go this writes ${r.would_write}` : `Wrote ${r.wrote}`);
        for (const s of r.steps) console.log(`${String(s.n).padStart(2)}. [${s.state}] ${s.step}  (${s.who})`);
      }
      if (!r.ok) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err?.message ?? String(err));
      process.exitCode = 1;
    });
}
