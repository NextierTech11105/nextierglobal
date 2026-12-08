// The Signal House AI Agents API: profiles, channels, deployments, number bindings, pauses,
// the held-replies queue, tools and knowledge. Reference: https://docs.signalhouse.io/agents
// Base address and bearer auth are taken from https://docs.signalhouse.io/openapi.json.
import { readFileSync } from "node:fs";
import { digits } from "../lib/util.mjs";

export const SIGNALHOUSE_API_URL = "https://v2.signalhouse.io";

export class AgentsApi {
  #token;
  constructor({ token, baseUrl = SIGNALHOUSE_API_URL, fetchImpl, timeoutMs = 30000 } = {}) {
    if (!token) throw new Error("no key: set the tenant's key variable in the environment");
    this.#token = token;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.fetch = fetchImpl ?? globalThis.fetch;
    this.timeoutMs = timeoutMs;
  }

  /** @returns {Promise<{ ok: boolean, status: number, body: any, text: string }>} */
  async request(method, path, { query, body } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const res = await this.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.#token}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, body: parsed, text: parsed ? "" : text.slice(0, 500) };
  }
}

const BUILTIN_TOOLS = ["check_business_hours", "knowledge_search", "escalate_to_human", "send_sms", "handoff_to_agent"];
const VOICE_ONLY = ["send_sms", "handoff_to_agent"];

/**
 * Turn one agent spec into the ordered list of calls that would build it. Nothing is called here.
 * The spec names no client: group, subgroup and numbers come from the tenant file.
 *
 * spec = {
 *   profile:  { name, systemPrompt | systemPromptFile, greeting?, guardrails? },
 *   channels: { sms?: {...}, webchat?: {...}, voice?: {...} },
 *   knowledge: [{ title, text, source? }],
 *   tools:     [{ name, description, type: "builtin"|"webhook"|"mcp", builtinKey?, webhookUrl?, mcpServerUrl?, channels? }],
 *   bindNumbers: true | ["1555..."]   // which of the tenant's numbers this agent answers
 * }
 */
export function planAgent(spec, tenant, { readFile = (f) => readFileSync(f, "utf8") } = {}) {
  const sh = tenant?.signalhouse ?? {};
  const problems = [];
  if (!sh.groupId) problems.push("the tenant file has no signalhouse.groupId");
  if (!sh.subgroupId) problems.push("the tenant file has no signalhouse.subgroupId");
  const p = spec?.profile ?? {};
  if (!p.name) problems.push("profile.name is missing");
  let systemPrompt = p.systemPrompt;
  if (!systemPrompt && p.systemPromptFile) systemPrompt = readFile(p.systemPromptFile);
  if (!systemPrompt) problems.push("profile.systemPrompt (or systemPromptFile) is missing");

  const steps = [];
  const ID = "<agentProfileId from step 1>";
  steps.push({
    method: "POST",
    path: "/agent/profiles",
    // Group-level (no subgroupId) so it can be deployed to the tenant's subgroup.
    body: { groupId: sh.groupId, name: p.name, systemPrompt, ...(p.greeting ? { greeting: p.greeting } : {}), ...(p.guardrails ? { guardrails: p.guardrails } : {}), sendAuthority: "review" },
    does: "Create the agent. Every reply is held for a person to approve (review).",
  });

  for (const [channel, cfg] of Object.entries(spec?.channels ?? {})) {
    if (!["webchat", "sms", "voice"].includes(channel)) {
      problems.push(`unknown channel: ${channel}`);
      continue;
    }
    for (const t of cfg?.allowedTools ?? []) {
      if (BUILTIN_TOOLS.includes(t) && VOICE_ONLY.includes(t) && channel !== "voice") problems.push(`${t} is voice only, not ${channel}`);
    }
    steps.push({ method: "PUT", path: `/agent/profiles/${ID}/channels/${channel}`, body: { enabled: true, ...cfg }, does: `Turn on the ${channel} channel.` });
  }

  for (const k of spec?.knowledge ?? []) {
    if (!k?.text) problems.push("a knowledge item has no text");
    steps.push({ method: "POST", path: "/agent/knowledge", body: { groupId: sh.groupId, subgroupId: sh.subgroupId, agentProfileId: ID, title: k.title, text: k.text, source: k.source ?? "manual" }, does: `Add knowledge: ${k.title ?? "(untitled)"}.` });
  }

  for (const t of spec?.tools ?? []) {
    const type = t.type ?? "builtin";
    if (type === "builtin" && !BUILTIN_TOOLS.includes(t.builtinKey)) problems.push(`tool ${t.name}: unknown builtinKey ${t.builtinKey}`);
    if (type === "webhook" && !/^https:\/\//.test(t.webhookUrl ?? "")) problems.push(`tool ${t.name}: webhookUrl must be https`);
    if (type === "mcp" && !/^https:\/\//.test(t.mcpServerUrl ?? "")) problems.push(`tool ${t.name}: mcpServerUrl must be https`);
    if (t.webhookAuth) problems.push(`tool ${t.name}: put webhookAuth in at approval time, never in a spec file`);
    const { webhookAuth: _dropped, ...rest } = t;
    steps.push({ method: "POST", path: "/agent/tools", body: { groupId: sh.groupId, subgroupId: sh.subgroupId, agentProfileId: ID, type, ...rest }, does: `Add tool: ${t.name}.` });
  }

  steps.push({ method: "PUT", path: `/agent/profiles/${ID}/deployments/${sh.subgroupId}`, body: { enabled: true, sendAuthorityOverride: null }, does: "Deploy to the tenant's subgroup, still in review." });

  const owned = (sh.senderNumbers ?? []).map(digits);
  const wanted = spec?.bindNumbers === true ? owned : (spec?.bindNumbers ?? []).map(digits);
  for (const n of wanted) {
    if (!owned.includes(n)) {
      problems.push("a number to bind is not one of this tenant's numbers");
      continue;
    }
    steps.push({
      method: "PUT",
      path: `/agent/endpoints/sms/${n}`,
      body: { agentProfileId: ID, answerMode: "all_inbound" },
      does: "Bind the number: this agent then answers EVERY inbound text on it.",
      warning: "If another system already answers this number, decide which one answers before this step.",
    });
  }

  steps.push({ method: "POST", path: `/agent/profiles/${ID}/publish`, does: "Publish. Until this step nothing answers anyone." });

  return { tenant: tenant?.tenant, sendAuthority: "review", problems, steps: steps.map((s, i) => ({ step: i + 1, press: "owner", ...s })) };
}
