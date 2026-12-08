#!/usr/bin/env node
// Signal House from the command line, one tenant at a time.
//
//   node signalhouse/cli.mjs discover
//   node signalhouse/cli.mjs verify   --tenant <slug>
//   node signalhouse/cli.mjs tools    --tenant <slug>
//   node signalhouse/cli.mjs call <tool> --tenant <slug> [--args '{"k":"v"}' | --args-file f.json]
//   node signalhouse/cli.mjs agents <GET|POST|PUT|DELETE> </agent/...> --tenant <slug> [--query '{}'] [--body-file f.json]
//   node signalhouse/cli.mjs agents plan --tenant <slug> --spec agent.json
//   node signalhouse/cli.mjs confirm <token> --tenant <slug> --approved-by "<name>"
//
// Reads run. Everything else waits for `confirm`, and only when SIGNALHOUSE_WRITES=on.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "../lib/util.mjs";
import { loadTenant, signalhouseKey, stateDir } from "../lib/tenant.mjs";
import { McpClient, McpError, discover } from "./mcp-client.mjs";
import { AgentsApi, planAgent } from "./agents.mjs";
import { confirm, requestAgentCall, requestTool, verify } from "./actions.mjs";
import { PolicyError, classifyTool } from "./policy.mjs";

const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
const jsonFlag = (flags, inline, file) => (flags[file] ? JSON.parse(readFileSync(flags[file], "utf8")) : flags[inline] ? JSON.parse(flags[inline]) : undefined);

async function connected(tenant, env) {
  const client = new McpClient({ token: signalhouseKey(tenant, env), url: env.SIGNALHOUSE_MCP_URL || undefined });
  await client.init();
  return client;
}

const waiting = (r, slug) =>
  [
    `NOT RUN. Waiting for a person.`,
    JSON.stringify(r.preview, null, 2),
    `To approve this one call (good until ${r.expiresAt}):`,
    `  node signalhouse/cli.mjs confirm ${r.token} --tenant ${slug} --approved-by "<your name>"`,
  ].join("\n");

export async function main(argv, env = process.env) {
  const flags = parseArgs(argv);
  const [cmd, a1, a2] = flags._;
  const state = stateDir(env);

  if (cmd === "discover") return out(await discover());
  if (!cmd || cmd === "help") return out(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 13).join("\n"));

  if (!flags.tenant) throw new PolicyError("every call names its tenant: --tenant <slug>", "NO_TENANT");
  const tenant = loadTenant(flags.tenant, env);

  if (cmd === "verify") {
    const r = await verify({ tenant, client: await connected(tenant, env) });
    out({ tenant: tenant.tenant, ...r });
    if (!r.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "tools") {
    const tools = await (await connected(tenant, env)).listTools();
    return out(tools.map((t) => `${classifyTool(t.name).padEnd(5)} ${t.name}`).sort().join("\n"));
  }

  if (cmd === "call") {
    if (!a1) throw new PolicyError("name the tool: call <tool>", "NO_TOOL");
    const r = await requestTool({ tenant, tool: a1, args: jsonFlag(flags, "args", "args-file") ?? {}, client: await connected(tenant, env), env, stateDir: state });
    return out(r.ran ? r.result.text || r.result.structured : waiting(r, tenant.tenant));
  }

  if (cmd === "agents" && a1 === "plan") {
    if (!flags.spec) throw new PolicyError("name the spec: --spec agent.json", "NO_SPEC");
    return out(planAgent(JSON.parse(readFileSync(flags.spec, "utf8")), tenant));
  }

  if (cmd === "agents") {
    const api = new AgentsApi({ token: signalhouseKey(tenant, env), baseUrl: env.SIGNALHOUSE_API_URL || undefined });
    const r = await requestAgentCall({ tenant, method: a1, path: a2, query: jsonFlag(flags, "query", "query-file"), body: jsonFlag(flags, "body", "body-file"), api, env, stateDir: state });
    return out(r.ran ? { status: r.result.status, body: r.result.body ?? r.result.text } : waiting(r, tenant.tenant));
  }

  if (cmd === "confirm") {
    const key = signalhouseKey(tenant, env);
    const r = await confirm({
      token: a1,
      approvedBy: flags["approved-by"],
      tenant,
      stateDir: state,
      // Only the one that is needed is built: the stored request says which.
      client: () => connected(tenant, env),
      api: () => new AgentsApi({ token: key, baseUrl: env.SIGNALHOUSE_API_URL || undefined }),
    });
    out({ ok: r.ok, messageId: r.messageId, answer: r.result.text || r.result.body || r.result.structured });
    if (!r.ok) process.exitCode = 1;
    return;
  }

  throw new PolicyError(`unknown command: ${cmd}`, "BAD_COMMAND");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((err) => {
    const known = err instanceof PolicyError || err instanceof McpError;
    console.error(known ? `${err.code ?? "ERROR"}: ${err.message}${err.hint ? `\n${err.hint}` : ""}` : err?.message ?? String(err));
    process.exitCode = err?.code === "WRITES_LOCKED" ? 3 : 1;
  });
}
