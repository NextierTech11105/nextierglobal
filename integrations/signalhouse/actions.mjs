// What the command line does, as functions a test can drive with a fake server.
import { audit, createPending, messageIdFrom, takePending } from "./gate.mjs";
import { PolicyError, classifyAgentCall, classifyTool, priceFromFeeSchedule, scopeAgentCall, scopeToolArgs, sendFacts, sendProblems, smsSegments, writesOn } from "./policy.mjs";

/**
 * Ask for a tool call. A read runs. Anything else is stored for a person to approve.
 * @param {{ tenant: object, tool: string, args?: object, client: object, env: object, stateDir: string, now?: number }} p
 */
export async function requestTool({ tenant, tool, args = {}, client, env, stateDir, now }) {
  const kind = classifyTool(tool);
  const tools = await client.listTools();
  const def = tools.find((t) => t.name === tool);
  if (!def) throw new PolicyError(`the server has no tool named ${tool}`, "NO_SUCH_TOOL");
  const scoped = scopeToolArgs({ tool, args, schema: def.inputSchema, tenant });

  if (kind === "read") {
    const result = await client.callTool(tool, scoped);
    return { ran: true, kind, result };
  }

  const base = { tenant: tenant.tenant, kind, target: `mcp:${tool}` };
  if (!writesOn(env)) {
    audit(stateDir, { ...base, status: "locked" });
    throw new PolicyError(`${tool} changes the account or reaches a person. Writes are locked: SIGNALHOUSE_WRITES is not "on".`, "WRITES_LOCKED");
  }

  const preview = { tool, tenant: tenant.tenant };
  if (kind === "send") {
    const problems = sendProblems({ args: scoped, tenant });
    if (problems.length) {
      audit(stateDir, { ...base, status: "refused", problems });
      throw new PolicyError(`${tool} refused:\n- ${problems.join("\n- ")}`, "SEND_REFUSED");
    }
    const facts = sendFacts(scoped);
    const seg = smsSegments(facts.text);
    let price = null;
    try {
      const fees = await client.callTool("get_fee_schedule", scopeToolArgs({ tool: "get_fee_schedule", args: {}, schema: tools.find((t) => t.name === "get_fee_schedule")?.inputSchema, tenant }));
      price = priceFromFeeSchedule(fees.text, tool);
    } catch {
      price = null;
    }
    const units = tool === "send_mms" ? 1 : seg.segments;
    Object.assign(preview, {
      from: facts.from,
      to: facts.to[0],
      text: facts.text,
      segments: seg.segments,
      encoding: seg.encoding,
      campaign: tenant.signalhouse?.campaignId ?? null,
      cost: price === null ? null : Number((price * units).toFixed(4)),
      costNote: price === null ? "price not read: run get_fee_schedule" : "account price x segments, before carrier pass-through fees",
    });
  } else {
    preview.args = scoped;
    preview.costNote = "if this charges the wallet, the server's own preview names the price";
  }

  const pending = createPending({ stateDir, ...base, args: scoped, preview, now });
  audit(stateDir, { ...base, status: "asked", token: pending.token, to: preview.to ?? null, from: preview.from ?? null });
  return { ran: false, kind, token: pending.token, expiresAt: pending.expiresAt, preview };
}

/**
 * Ask for an AI Agents API call. GET runs. Anything else is stored for a person to approve.
 * @param {{ tenant: object, method: string, path: string, query?: object, body?: object, api: object, env: object, stateDir: string, now?: number }} p
 */
export async function requestAgentCall({ tenant, method, path, query, body, api, env, stateDir, now }) {
  const m = String(method).toUpperCase();
  const kind = classifyAgentCall(m, path);
  const scoped = scopeAgentCall({ method: m, path, query, body, tenant, env });
  if (kind === "read") {
    const result = await api.request("GET", path, { query: scoped.query });
    return { ran: true, kind, result };
  }
  const base = { tenant: tenant.tenant, kind, target: `agents:${m} ${path}` };
  if (!writesOn(env)) {
    audit(stateDir, { ...base, status: "locked" });
    throw new PolicyError(`${m} ${path} changes the account. Writes are locked: SIGNALHOUSE_WRITES is not "on".`, "WRITES_LOCKED");
  }
  if (kind === "send" && tenant.signalhouse?.sends !== "on") {
    audit(stateDir, { ...base, status: "refused", problems: ["sends are off for this tenant"] });
    throw new PolicyError(`approving a held reply sends it to a person, and sends are off for ${tenant.tenant}`, "SEND_REFUSED");
  }
  const preview = { method: m, path, tenant: tenant.tenant, query: scoped.query, body: scoped.body ?? null };
  const pending = createPending({ stateDir, ...base, args: { method: m, path, query: scoped.query, body: scoped.body ?? null }, preview, now });
  audit(stateDir, { ...base, status: "asked", token: pending.token });
  return { ran: false, kind, token: pending.token, expiresAt: pending.expiresAt, preview };
}

/**
 * A person approved one stored request. Log first, then make the one call, then log the answer.
 * @param {{ token: string, approvedBy: string, tenant: object, client?: object, api?: object, stateDir: string, now?: number }} p
 */
export async function confirm({ token, approvedBy, tenant, client, api, stateDir, now }) {
  if (!approvedBy || !String(approvedBy).trim()) throw new PolicyError("say who approved it: --approved-by <name>", "NO_APPROVER");
  const pending = takePending({ stateDir, token, now });
  if (pending.tenant !== tenant.tenant) throw new PolicyError(`that approval belongs to tenant ${pending.tenant}, not ${tenant.tenant}`, "WRONG_TENANT");

  const p = pending.preview ?? {};
  const line = {
    tenant: pending.tenant,
    kind: pending.kind,
    target: pending.target,
    token,
    approvedBy: String(approvedBy).trim(),
    campaign: p.campaign ?? null,
    from: p.from ?? null,
    to: p.to ?? null,
    cost: p.cost ?? null,
  };
  audit(stateDir, { ...line, status: "approved" }); // before the call goes out

  let result;
  let ok = false;
  try {
    // client and api may be given as objects or as functions that build them: only the one the
    // stored request needs is ever built.
    const made = async (x) => (typeof x === "function" ? await x() : await x);
    if (pending.target.startsWith("mcp:")) {
      result = await (await made(client)).callTool(pending.target.slice(4), pending.args);
      ok = !result.isError;
    } else {
      const a = pending.args;
      result = await (await made(api)).request(a.method, a.path, { query: a.query, body: a.body ?? undefined });
      ok = result.ok;
    }
  } catch (err) {
    audit(stateDir, { ...line, status: "failed", error: err?.message ?? "error" });
    throw err;
  }
  const messageId = messageIdFrom(result);
  audit(stateDir, { ...line, status: ok ? "done" : "failed", messageId });
  return { ok, messageId, result, pending };
}

/** The two reads that prove the connection: numbers and wallet. */
export async function verify({ tenant, client }) {
  const tools = await client.listTools();
  const schema = (n) => tools.find((t) => t.name === n)?.inputSchema;
  const numbers = await client.callTool("list_numbers", scopeToolArgs({ tool: "list_numbers", args: {}, schema: schema("list_numbers"), tenant }));
  const wallet = await client.callTool("get_wallet_balance", scopeToolArgs({ tool: "get_wallet_balance", args: {}, schema: schema("get_wallet_balance"), tenant }));
  const count = (numbers.text.match(/^\s*[•*-]\s*\+?\d{10,15}\b/gm) ?? []).length;
  const balance = wallet.text.match(/Available to spend:\s*\$([0-9.,]+)/i)?.[1] ?? wallet.text.match(/Balance:\s*\$([0-9.,]+)/i)?.[1] ?? null;
  return {
    ok: !numbers.isError && !wallet.isError,
    tools: tools.length,
    numbers: { ok: !numbers.isError, count },
    wallet: { ok: !wallet.isError, available: balance },
  };
}
