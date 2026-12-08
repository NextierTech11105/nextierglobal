// The first half runs anywhere. The second half needs a real Postgres and runs when PG_ADMIN_URL
// is set (the repository's workflow starts one). It creates two throwaway tenants, proves the
// wall between them, and removes them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { sampleRecord } from "./sample.mjs";
import { load, loadSql, prepareLoad } from "./load.mjs";
import { proveIsolation } from "./isolation.mjs";
import { lakeNames, plan, provision, schemaSql, unprovision } from "./provision.mjs";
import { connEnv, databaseOf, jsonLit, lit, psql, retarget } from "./psql.mjs";

const ADMIN = process.env.PG_ADMIN_URL;

test("names and SQL are built only from a checked slug", () => {
  assert.deepEqual(lakeNames("my-client"), { database: "my_client_lake", role: "my_client_atlas" });
  assert.throws(() => lakeNames("x; drop database y"), /tenant slug must match/);
  assert.throws(() => schemaSql("Robert'); --"), /tenant slug must match/);
  const sql = schemaSql("my-client");
  assert.ok(!sql.includes("{{"));
  assert.match(sql, /check \(tenant = 'my-client'\)/);
  assert.match(sql, /grant select, insert on atlas\.estate_records, atlas\.load_log to my_client_atlas;/);
  assert.ok(!/grant[^;]*\b(update|delete)\b/i.test(sql), "the tenant login is never given update or delete");
  assert.equal(plan("my-client").length, 4);
});

test("values are quoted so a record cannot break out of its statement", () => {
  assert.equal(lit("O'Brien"), "'O''Brien'");
  assert.throws(() => lit("a\0b"), /NUL/);
  const j = jsonLit({ note: "$j$ and $$ and '; drop table x; --" });
  const tag = j.match(/^\$(j[a-f0-9]{12})\$/)[1];
  assert.ok(j.endsWith(`$${tag}$::jsonb`));
  assert.equal(j.split(`$${tag}$`).length, 3, "the tag appears only at the two ends");
});

test("a database address is taken apart without its password reaching a command line", () => {
  const env = connEnv("postgres://user:p%40ss@db.example:6543/a_lake?sslmode=require");
  assert.deepEqual({ h: env.PGHOST, p: env.PGPORT, u: env.PGUSER, w: env.PGPASSWORD, d: env.PGDATABASE, s: env.PGSSLMODE }, { h: "db.example", p: "6543", u: "user", w: "p@ss", d: "a_lake", s: "require" });
  assert.equal(databaseOf(retarget("postgres://u:p@h/x", { database: "b_lake" })), "b_lake");
  let args;
  psql("postgres://u:secret-pw@h/x", "select 1;", { spawn: (cmd, a, o) => ((args = { cmd, a, input: o.input }), { status: 0, stdout: "1\n", stderr: "" }) });
  assert.ok(!JSON.stringify(args.a).includes("secret-pw"));
  const failed = psql("postgres://u:secret-pw@h/x", "x", { allowFail: true, spawn: () => ({ status: 2, stdout: "", stderr: 'connection to "postgres://u:secret-pw@h/x" failed' }) });
  assert.ok(!failed.err.includes("secret-pw"), "an error never carries the password");
});

test("a record tagged for another tenant is refused before it reaches the database", () => {
  const records = [sampleRecord("tenant-a", 1), sampleRecord("tenant-b", 2), sampleRecord("tenant-a", 1), { tenant: "tenant-a", record_id: "tenant-a:x" }, { __unreadable: true, line: 5 }];
  const { accepted, refused } = prepareLoad({ slug: "tenant-a", records });
  assert.equal(accepted.length, 1, "the same record twice is one row");
  assert.deepEqual(refused.map((r) => r.index), [1, 3, 4]);
  assert.match(refused[0].why, /tagged for tenant "tenant-b", not "tenant-a"/);
  const sql = loadSql({ slug: "tenant-a", accepted, refusedCount: refused.length, fileSha: "abc", rowsIn: records.length });
  assert.ok(!sql.includes("tenant-b"), "nothing of the other tenant's is in the SQL");
  assert.match(sql, /on conflict do nothing/);
  let sent;
  const r = load({ url: "postgres://u:p@h/tenant_a_lake", slug: "tenant-a", records, run: (_url, s) => ((sent = s), { ok: true, out: "1", err: "" }) });
  assert.deepEqual({ in: r.rows_in, new: r.rows_new, refused: r.rows_refused }, { in: 5, new: 1, refused: 3 });
  assert.ok(sent.includes("this lake does not belong to tenant"));
});

// ── against a real Postgres ───────────────────────────────────────────────────────────────────
const suffix = randomBytes(3).toString("hex");
const A = `iso-a-${suffix}`;
const B = `iso-b-${suffix}`;
const made = [];
after(() => {
  for (const slug of made) {
    try {
      unprovision({ adminUrl: ADMIN, slug });
    } catch {
      /* best effort on a throwaway cluster */
    }
  }
});

test("on a real Postgres: two tenants, each loaded, neither can see or touch the other", { skip: ADMIN ? false : "PG_ADMIN_URL is not set: this proof runs in the repository workflow" }, () => {
  const pw = () => randomBytes(18).toString("hex");
  made.push(A, B);
  const a = { slug: A, url: provision({ adminUrl: ADMIN, slug: A, password: pw() }).url };
  const b = { slug: B, url: provision({ adminUrl: ADMIN, slug: B, password: pw() }).url };

  // Each tenant's file holds its own records plus one of the other's by mistake.
  const fileA = [sampleRecord(A, 1), sampleRecord(A, 2), sampleRecord(B, 3)];
  const fileB = [sampleRecord(B, 3), sampleRecord(B, 4), sampleRecord(A, 1)];
  const la = load({ url: a.url, slug: A, records: fileA });
  const lb = load({ url: b.url, slug: B, records: fileB });
  assert.deepEqual({ new: la.rows_new, refused: la.rows_refused }, { new: 2, refused: 1 });
  assert.deepEqual({ new: lb.rows_new, refused: lb.rows_refused }, { new: 2, refused: 1 });

  // The same file again changes nothing. A changed record becomes a second version, the first stays.
  assert.equal(load({ url: a.url, slug: A, records: fileA }).rows_new, 0);
  assert.equal(load({ url: a.url, slug: A, records: [sampleRecord(A, 1, { note: "second look" })] }).rows_new, 1);
  assert.equal(psql(a.url, `select count(*) from atlas.estate_records where record_id = '${A}:nyc:4000010001';`).out, "2");
  assert.equal(psql(a.url, `select count(*) from atlas.estate_current;`).out, "2");

  // What each tenant can see is exactly its own.
  const ids = (t) => psql(t.url, `select string_agg(distinct split_part(record_id, ':', 1), ',') from atlas.estate_records;`).out;
  assert.equal(ids(a), A);
  assert.equal(ids(b), B);

  // Loading tenant A's file with tenant B's login and slug: every A row is refused, B is unchanged.
  const wrong = load({ url: b.url, slug: B, records: [sampleRecord(A, 9)] });
  assert.deepEqual({ new: wrong.rows_new, refused: wrong.rows_refused }, { new: 0, refused: 1 });
  // And pointing tenant A's slug at tenant B's lake is stopped by the lake itself.
  assert.throws(() => load({ url: b.url, slug: A, records: [sampleRecord(A, 9)] }), /does not belong to tenant|violates check constraint/);

  const proof = proveIsolation([a, b]);
  for (const c of proof.checks) assert.ok(c.pass, `${c.check}: ${c.detail}`);
  assert.equal(proof.checks.length, 12);
  assert.equal(proof.ok, true);

  // Zero cross-tenant rows, read by the admin across both lakes.
  for (const t of [a, b]) {
    const db = lakeNames(t.slug).database;
    assert.equal(psql(retarget(ADMIN, { database: db }), `select count(*) from atlas.estate_records where tenant <> '${t.slug}';`).out, "0");
  }
});
