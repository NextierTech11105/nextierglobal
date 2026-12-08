import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CADENCE, atlasRules, buildTenant, onboard, readRegistry } from "./onboard.mjs";
import { load } from "../lake/load.mjs";
import { unprovision, lakeNames } from "../lake/provision.mjs";
import { psql, retarget } from "../lake/psql.mjs";
import { sampleRecord } from "../lake/sample.mjs";
import { bannedWordsIn } from "../lib/util.mjs";

const ADMIN = process.env.PG_ADMIN_URL;
const answers = (tenant, extra = {}) => ({ tenant, workspace: "Made Up Realty", owner: "Pat Example", capacity: "agent", "lead-source": "lake", counties: "Queens, Kings", states: "ny", sender: "+1 (555) 010-0001", social: "instagram:madeup,facebook:Made Up Realty", ...extra });
const out = () => mkdtempSync(join(tmpdir(), "onboard-"));

test("the answers are checked, and every problem is named", () => {
  const { problems } = buildTenant({ tenant: "Bad Slug", capacity: "Agent!", "lead-source": "somewhere", states: "New York", social: "tiktok:x" });
  assert.equal(problems.length, 8);
  const { tenant } = buildTenant(answers("made-up-realty"));
  assert.deepEqual(tenant.enrichment, { counties: ["Queens", "Kings"], states: ["NY"] });
  assert.equal(tenant.signalhouse.keyEnv, "SIGNALHOUSE_API_KEY_MADE_UP_REALTY");
  assert.equal(tenant.signalhouse.sends, "off");
  assert.deepEqual(tenant.signalhouse.senderNumbers, ["15550100001"]);
  assert.equal(tenant.lake.database, "made_up_realty_lake");
  assert.equal(tenant.lake.urlEnv, "LAKE_URL_MADE_UP_REALTY");
});

test("without --go nothing is written", async () => {
  const dir = out();
  const r = await onboard({ input: answers("made-up-realty"), outDir: dir, go: false, env: {} });
  assert.equal(r.dry_run, true);
  assert.equal(r.steps.length, 12);
  assert.equal(existsSync(join(dir, "made-up-realty")), false);
  assert.equal(existsSync(join(dir, "registry.jsonl")), false);
});

test("with --go: the tenant file, Atlas's rules, the runbook and one registry line", async () => {
  const dir = out();
  const r = await onboard({ input: answers("made-up-realty"), outDir: dir, go: true, env: {}, now: "2026-01-02T03:04:05.000Z" });
  assert.equal(r.ok, true);
  const tenant = JSON.parse(readFileSync(join(dir, "made-up-realty", "tenant.json"), "utf8"));
  assert.equal(tenant.lake.isolationProof, null, "no proof is claimed when no lake was provisioned");
  const rules = JSON.parse(readFileSync(join(dir, "made-up-realty", "atlas-rules.json"), "utf8"));
  assert.deepEqual(rules.content.cadence, CADENCE);
  assert.match(rules.content.status, /draft/);
  assert.match(rules.content.hand_raises, /same hour/);
  const book = readFileSync(join(dir, "made-up-realty", "RUNBOOK.md"), "utf8");
  assert.match(book, /# Made Up Realty: onboarding runbook/);
  assert.match(book, /Not proven yet/);
  assert.match(book, /Monday: deal story/);
  assert.match(book, /Every post is a draft until the owner presses publish/);
  assert.deepEqual(bannedWordsIn(book), []);
  assert.deepEqual(readRegistry(dir), [{ tenant: "made-up-realty", owner: "Pat Example", capacity: "agent", lake_id: "made_up_realty_lake", signalhouse_group: null, onboarded: "2026-01-02" }]);

  // Running it again keeps one line and the first date. Another owner cannot take the slug.
  await onboard({ input: answers("made-up-realty"), outDir: dir, go: true, env: {}, now: "2026-02-02T00:00:00.000Z" });
  assert.equal(readRegistry(dir).length, 1);
  assert.equal(readRegistry(dir)[0].onboarded, "2026-01-02");
  const taken = await onboard({ input: answers("made-up-realty", { owner: "Someone Else" }), outDir: dir, go: true, env: {} });
  assert.equal(taken.ok, false);
  assert.match(taken.problems[0], /already belongs to another owner/);
});

test("Atlas's rules are for one tenant and keep the owner's press", () => {
  const rules = atlasRules(buildTenant(answers("made-up-realty")).tenant);
  assert.equal(rules.tenant, "made-up-realty");
  assert.match(rules.scope, /This tenant only/);
  assert.match(rules.enrichment.relatives, /Facebook friend match.*not found in friends/);
  assert.ok(rules.never.some((n) => /without the owner's approval/.test(n)));
});

test("a failed wall is recorded as failed, and the run is not ok", async () => {
  const dir = out();
  const r = await onboard({
    input: answers("made-up-realty"), outDir: dir, go: true, env: { PG_ADMIN_URL: "postgres://a:b@h/postgres", LAKE_ROLE_PASSWORD: "x".repeat(16) },
    deps: { provision: () => ({ created: true, url: "postgres://t:p@h/made_up_realty_lake" }), checkOwn: () => [{ check: "zero rows tagged for another tenant", pass: false, detail: "3 foreign rows" }] },
  });
  assert.equal(r.ok, false);
  assert.match(readFileSync(join(dir, "made-up-realty", "RUNBOOK.md"), "utf8"), /FAILED .*Load nothing until this passes/);
});

// ── against a real Postgres: a new test tenant, onboarded by the command, walled from the one before it ──
const suffix = randomBytes(3).toString("hex");
const FIRST = `onb-a-${suffix}`;
const SECOND = `onb-b-${suffix}`;
after(() => {
  if (!ADMIN) return;
  for (const slug of [FIRST, SECOND]) {
    try {
      unprovision({ adminUrl: ADMIN, slug });
    } catch {
      /* best effort on a throwaway cluster */
    }
  }
});

test("on a real Postgres: a new tenant is onboarded and passes the wall with zero cross-tenant rows", { skip: ADMIN ? false : "PG_ADMIN_URL is not set: this proof runs in the repository workflow" }, async () => {
  const dir = out();
  const pwA = randomBytes(18).toString("hex");
  const pwB = randomBytes(18).toString("hex");
  const urlOf = (slug, pw) => retarget(ADMIN, { database: lakeNames(slug).database, user: lakeNames(slug).role, password: pw });

  // The first tenant: only its own lake to check.
  const a = await onboard({ input: answers(FIRST), outDir: dir, go: true, env: { PG_ADMIN_URL: ADMIN, LAKE_ROLE_PASSWORD: pwA } });
  assert.equal(a.ok, true);
  assert.equal(a.results.proof.ok, true);
  assert.deepEqual(a.results.proof.against, []);
  assert.equal(load({ url: urlOf(FIRST, pwA), slug: FIRST, records: [sampleRecord(FIRST, 1), sampleRecord(FIRST, 2)] }).rows_new, 2);

  // The second tenant is checked against the first, both ways, before it holds a single lead.
  const firstUrlEnv = `LAKE_URL_${FIRST.replace(/-/g, "_").toUpperCase()}`;
  const b = await onboard({ input: answers(SECOND, { owner: "Riley Example", workspace: "Second Made Up Co" }), outDir: dir, go: true, env: { PG_ADMIN_URL: ADMIN, LAKE_ROLE_PASSWORD: pwB, [firstUrlEnv]: urlOf(FIRST, pwA) } });
  assert.equal(b.ok, true);
  assert.equal(b.results.proof.ok, true);
  assert.deepEqual(b.results.proof.against, [FIRST]);
  assert.equal(b.results.proof.checks, 12);
  assert.equal(psql(urlOf(SECOND, pwB), `select count(*) from atlas.estate_records;`).out, "0", "the new lake starts empty");

  const book = readFileSync(join(dir, SECOND, "RUNBOOK.md"), "utf8");
  assert.match(book, new RegExp(`12 checks passed against ${FIRST}\\. Zero cross-tenant rows\\.`));
  assert.equal(readRegistry(dir).length, 2);

  // After loading the second tenant, each lake still holds only its own.
  load({ url: urlOf(SECOND, pwB), slug: SECOND, records: [sampleRecord(SECOND, 5), sampleRecord(FIRST, 1)] });
  for (const slug of [FIRST, SECOND]) {
    assert.equal(psql(retarget(ADMIN, { database: lakeNames(slug).database }), `select count(*) from atlas.estate_records where tenant <> '${slug}';`).out, "0");
  }
});
