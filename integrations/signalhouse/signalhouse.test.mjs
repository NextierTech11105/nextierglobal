// Runs against a stand-in server on this machine. Nothing here reaches Signal House.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, McpError, parseSse } from "./mcp-client.mjs";
import { confirm, requestAgentCall, requestTool, verify } from "./actions.mjs";
import { logFile } from "./gate.mjs";
import { PolicyError, classifyAgentCall, classifyTool, priceFromFeeSchedule, scopeAgentCall, sendProblems, smsSegments } from "./policy.mjs";
import { planAgent } from "./agents.mjs";

const KEY = "test-key-not-real";
const TOOLS = [
  { name: "list_numbers", inputSchema: { type: "object", properties: { groupId: {}, subgroupId: {} } } },
  { name: "get_wallet_balance", inputSchema: { type: "object", properties: { groupId: {} } } },
  { name: "get_fee_schedule", inputSchema: { type: "object", properties: { groupId: {} } } },
  { name: "send_sms", inputSchema: { type: "object", properties: { senderPhoneNumber: {}, recipientPhoneNumber: {}, messageBody: {} } } },
  { name: "purchase_number", inputSchema: { type: "object", properties: { subgroupId: {} } } },
];

let server;
let url;
const calls = []; // every tools/call the stand-in server received
const agentCalls = [];

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="x"', "Content-Type": "application/json" });
        return res.end('{"error":"Missing or invalid Authorization header"}');
      }
      if (req.url.startsWith("/agent")) {
        agentCalls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ data: [], sentMessageId: "aaaaaaaaaaaaaaaaaaaaaaaa" }));
      }
      const msg = JSON.parse(raw);
      if (msg.id === undefined) return res.writeHead(202).end();
      let result;
      if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "0" } };
      else if (msg.method === "tools/list") result = { tools: TOOLS };
      else if (msg.method === "tools/call") {
        calls.push(msg.params);
        const n = msg.params.name;
        const text =
          n === "list_numbers"
            ? "Found 2 number(s):\n\n• 15550100001 — READY (Subgroup: S0000001, Campaign: C000001)\n• 15550100002 — READY (Subgroup: S0000001, Campaign: C000001)"
            : n === "get_wallet_balance"
              ? "Wallet for group G0000001:\n• Balance: $12.50\n• Available to spend: $12.50"
              : n === "get_fee_schedule"
                ? "• SMS outbound, per segment (10DLC): $0.0065\n• MMS outbound, per message (10DLC): $0.02"
                : n === "send_sms"
                  ? "Message accepted. Message ID: 0123456789abcdef01234567"
                  : "ok";
        result = { content: [{ type: "text", text }] };
      }
      const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      // tools/list answers as an event stream, everything else as plain JSON: the client reads both.
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-1" });
        return res.end(`event: message\ndata: ${body}\n\n`);
      }
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" });
      res.end(body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const tenantA = () => ({ tenant: "tenant-a", signalhouse: { keyEnv: "K", groupId: "G0000001", subgroupId: "S0000001", campaignId: "C000001", senderNumbers: ["15550100001"], sends: "off" } });
const newState = () => mkdtempSync(join(tmpdir(), "sh-state-"));
const client = async () => {
  const c = new McpClient({ url: `${url}/mcp`, token: KEY });
  await c.init();
  return c;
};
const log = (state) => readFileSync(logFile(state), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a wrong key is refused, and the key is not in the error", async () => {
  const c = new McpClient({ url: `${url}/mcp`, token: "wrong-key-value" });
  await assert.rejects(c.init(), (e) => e instanceof McpError && e.code === "UNAUTHORIZED" && !JSON.stringify({ m: e.message, h: e.hint }).includes("wrong-key-value"));
});

test("verify reads numbers and wallet, scoped to the tenant", async () => {
  calls.length = 0;
  const r = await verify({ tenant: tenantA(), client: await client() });
  assert.deepEqual(r, { ok: true, tools: TOOLS.length, numbers: { ok: true, count: 2 }, wallet: { ok: true, available: "12.50" } });
  assert.deepEqual(calls[0], { name: "list_numbers", arguments: { groupId: "G0000001", subgroupId: "S0000001" } });
});

test("a read naming another tenant's subgroup is refused before any call", async () => {
  calls.length = 0;
  await assert.rejects(
    requestTool({ tenant: tenantA(), tool: "list_numbers", args: { subgroupId: "S9999999" }, client: await client(), env: {}, stateDir: newState() }),
    (e) => e instanceof PolicyError && e.code === "WRONG_TENANT",
  );
  assert.equal(calls.length, 0);
});

test("a write is locked unless the switch is on, and the refusal is logged", async () => {
  calls.length = 0;
  const state = newState();
  await assert.rejects(
    requestTool({ tenant: tenantA(), tool: "purchase_number", args: {}, client: await client(), env: {}, stateDir: state }),
    (e) => e.code === "WRITES_LOCKED",
  );
  assert.equal(calls.length, 0);
  assert.equal(log(state)[0].status, "locked");
});

test("a send needs the tenant's sends on, one recipient, the tenant's own sender, and clean copy", () => {
  const t = tenantA();
  const good = { senderPhoneNumber: "15550100001", recipientPhoneNumber: ["15550109999"], messageBody: "Is it okay if I text you about your property? Reply STOP to opt out." };
  assert.match(sendProblems({ args: good, tenant: t })[0], /sends are off/);
  t.signalhouse.sends = "on";
  assert.deepEqual(sendProblems({ args: good, tenant: t }), []);
  assert.match(sendProblems({ args: { ...good, recipientPhoneNumber: ["15550109999", "15550108888"] }, tenant: t })[0], /one recipient per call, got 2/);
  assert.match(sendProblems({ args: { ...good, senderPhoneNumber: "15550100777" }, tenant: t })[0], /not one of this tenant's numbers/);
  assert.match(sendProblems({ args: { ...good, messageBody: "A free review of your home" }, tenant: t })[0], /never used in copy: free/);
});

test("an approved send: asked, shown, approved by name, sent once, logged before and after", async () => {
  calls.length = 0;
  const state = newState();
  const t = tenantA();
  t.signalhouse.sends = "on";
  const env = { SIGNALHOUSE_WRITES: "on" };
  const args = { senderPhoneNumber: "15550100001", recipientPhoneNumber: ["15550109999"], messageBody: "Is it okay if I text you about your property? Reply STOP to opt out." };

  const asked = await requestTool({ tenant: t, tool: "send_sms", args, client: await client(), env, stateDir: state });
  assert.equal(asked.ran, false);
  assert.equal(asked.preview.to, "15550109999");
  assert.equal(asked.preview.segments, 1);
  assert.equal(asked.preview.cost, 0.0065);
  assert.equal(calls.filter((c) => c.name === "send_sms").length, 0, "asking sends nothing");

  await assert.rejects(confirm({ token: asked.token, approvedBy: "", tenant: t, client: client, stateDir: state }), (e) => e.code === "NO_APPROVER");
  assert.equal(readdirSync(join(state, "pending")).length, 1, "a refused approval leaves the request waiting");

  const done = await confirm({ token: asked.token, approvedBy: "Owner", tenant: t, client: client, stateDir: state });
  assert.equal(done.ok, true);
  assert.equal(done.messageId, "0123456789abcdef01234567");
  assert.equal(calls.filter((c) => c.name === "send_sms").length, 1);

  await assert.rejects(confirm({ token: asked.token, approvedBy: "Owner", tenant: t, client: client, stateDir: state }), (e) => e.code === "NO_SUCH_TOKEN");
  assert.equal(calls.filter((c) => c.name === "send_sms").length, 1, "one approval is one send");

  const lines = log(state);
  assert.deepEqual(lines.map((l) => l.status), ["asked", "approved", "done"]);
  const last = lines.at(-1);
  assert.deepEqual(
    { tenant: last.tenant, campaign: last.campaign, from: last.from, to: last.to, cost: last.cost, messageId: last.messageId, approvedBy: last.approvedBy },
    { tenant: "tenant-a", campaign: "C000001", from: "15550100001", to: "15550109999", cost: 0.0065, messageId: "0123456789abcdef01234567", approvedBy: "Owner" },
  );
  assert.ok(!readFileSync(logFile(state), "utf8").includes(KEY), "the key is never in the log");
  rmSync(state, { recursive: true, force: true });
});

test("an approval expires, and one tenant cannot use another tenant's approval", async () => {
  const state = newState();
  const t = tenantA();
  t.signalhouse.sends = "on";
  const env = { SIGNALHOUSE_WRITES: "on" };
  const args = { senderPhoneNumber: "15550100001", recipientPhoneNumber: ["15550109999"], messageBody: "Okay to text you? Reply STOP to opt out." };
  const old = await requestTool({ tenant: t, tool: "send_sms", args, client: await client(), env, stateDir: state, now: Date.now() - 16 * 60 * 1000 });
  await assert.rejects(confirm({ token: old.token, approvedBy: "Owner", tenant: t, client, stateDir: state }), (e) => e.code === "EXPIRED");
  const fresh = await requestTool({ tenant: t, tool: "send_sms", args, client: await client(), env, stateDir: state });
  await assert.rejects(confirm({ token: fresh.token, approvedBy: "Owner", tenant: { ...tenantA(), tenant: "tenant-b" }, client, stateDir: state }), (e) => e.code === "WRONG_TENANT");
});

test("tools are read only when they are on the read list", () => {
  assert.equal(classifyTool("list_numbers"), "read");
  assert.equal(classifyTool("send_mms"), "send");
  assert.equal(classifyTool("release_number"), "write");
  assert.equal(classifyTool("a_tool_added_next_year"), "write");
});

test("segments and price", () => {
  assert.deepEqual(smsSegments("a".repeat(160)), { encoding: "GSM-7", length: 160, segments: 1 });
  assert.equal(smsSegments("a".repeat(161)).segments, 2);
  assert.equal(smsSegments("café ☕").encoding, "UCS-2");
  assert.equal(priceFromFeeSchedule("• SMS outbound, per segment (10DLC): $0.0065", "send_sms"), 0.0065);
  assert.equal(priceFromFeeSchedule("nothing here", "send_sms"), null);
});

test("event stream answers are read by id", () => {
  assert.deepEqual(parseSse('event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":1}}\n\n', 7).result, { ok: 1 });
});

test("agents: reads run inside the tenant, writes wait, autopilot is refused", async () => {
  agentCalls.length = 0;
  const state = newState();
  const t = tenantA();
  const { AgentsApi } = await import("./agents.mjs");
  const api = new AgentsApi({ token: KEY, baseUrl: url });

  const read = await requestAgentCall({ tenant: t, method: "GET", path: "/agent/drafts", query: { status: "pending" }, api, env: {}, stateDir: state });
  assert.equal(read.ran, true);
  assert.match(agentCalls[0].url, /groupId=G0000001/);
  assert.match(agentCalls[0].url, /subgroupId=S0000001/);

  await assert.rejects(requestAgentCall({ tenant: t, method: "POST", path: "/agent/profiles", body: { name: "x" }, api, env: {}, stateDir: state }), (e) => e.code === "WRITES_LOCKED");
  const env = { SIGNALHOUSE_WRITES: "on" };
  await assert.rejects(
    requestAgentCall({ tenant: t, method: "POST", path: "/agent/profiles", body: { name: "x", sendAuthority: "autopilot" }, api, env, stateDir: state }),
    (e) => e.code === "AUTOPILOT_LOCKED",
  );
  await assert.rejects(requestAgentCall({ tenant: t, method: "PUT", path: "/agent/profiles/AGP1/deployments/S9999999", body: {}, api, env, stateDir: state }), (e) => e.code === "WRONG_TENANT");
  await assert.rejects(requestAgentCall({ tenant: t, method: "PUT", path: "/agent/endpoints/sms/15550100777", body: { agentProfileId: "AGP1" }, api, env, stateDir: state }), (e) => e.code === "WRONG_TENANT");
  await assert.rejects(requestAgentCall({ tenant: t, method: "POST", path: "/agent/drafts/ARD1/approve", api, env, stateDir: state }), (e) => e.code === "SEND_REFUSED");

  const before = agentCalls.length;
  const asked = await requestAgentCall({ tenant: t, method: "POST", path: "/agent/profiles", body: { name: "x" }, api, env, stateDir: state });
  assert.equal(asked.ran, false);
  assert.equal(asked.preview.body.sendAuthority, "review");
  assert.equal(asked.preview.body.groupId, "G0000001");
  assert.equal(agentCalls.length, before, "asking calls nothing");
  const done = await confirm({ token: asked.token, approvedBy: "Owner", tenant: t, api, stateDir: state });
  assert.equal(done.ok, true);
  assert.equal(agentCalls.at(-1).body.sendAuthority, "review");
});

test("agents: classify and scope", () => {
  assert.equal(classifyAgentCall("GET", "/agent/profiles"), "read");
  assert.equal(classifyAgentCall("POST", "/agent/drafts/ARD1/approve"), "send");
  assert.equal(classifyAgentCall("POST", "/agent/drafts/ARD1/reject"), "write");
  assert.throws(() => scopeAgentCall({ method: "GET", path: "/user", tenant: tenantA(), env: {} }), (e) => e.code === "BAD_PATH");
  assert.throws(() => scopeAgentCall({ method: "GET", path: "/agent/../user", tenant: tenantA(), env: {} }), (e) => e.code === "BAD_PATH");
});

test("agents: a spec becomes an ordered plan in review mode, with nothing called", () => {
  const plan = planAgent(
    { profile: { name: "Front desk", systemPrompt: "Answer plainly." }, channels: { sms: { allowedTools: ["knowledge_search", "escalate_to_human"] } }, knowledge: [{ title: "Hours", text: "Weekdays 9 to 5." }], bindNumbers: true },
    tenantA(),
  );
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(
    plan.steps.map((s) => `${s.method} ${s.path.replace(/<[^>]+>/, ":id")}`),
    ["POST /agent/profiles", "PUT /agent/profiles/:id/channels/sms", "POST /agent/knowledge", "PUT /agent/profiles/:id/deployments/S0000001", "PUT /agent/endpoints/sms/15550100001", "POST /agent/profiles/:id/publish"],
  );
  assert.equal(plan.steps[0].body.sendAuthority, "review");
  assert.ok(plan.steps.every((s) => s.press === "owner"));
  const bad = planAgent({ profile: { name: "x", systemPrompt: "y" }, channels: { sms: { allowedTools: ["send_sms"] } }, bindNumbers: ["15550100777"] }, tenantA());
  assert.equal(bad.problems.length, 2);
});
