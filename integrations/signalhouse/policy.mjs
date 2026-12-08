// What a call is allowed to do. Pure functions: no network, no disk.
//
// Three kinds of call:
//   read   runs at once
//   write  changes the account or spends the wallet: needs the switch on and one approval per call
//   send   puts a text in front of a person: everything a write needs, plus the tenant's own
//          sends switch, exactly one recipient, and a sender the tenant owns
//
// Default deny: a tool that is not on the read list is a write.
import { bannedWordsIn, digits } from "../lib/util.mjs";

export const READ_TOOLS = new Set([
  "list_groups",
  "list_subgroups",
  "list_brands",
  "get_brand_status",
  "get_brand_appeal_status",
  "list_campaigns",
  "get_campaign_status",
  "list_numbers",
  "search_available_numbers",
  "get_message_status",
  "get_wallet_balance",
  "get_fee_schedule",
  "list_transactions",
  "get_documentation",
  "get_onboarding_status",
  "get_registration_catalog",
]);

export const SEND_TOOLS = new Set(["send_sms", "send_mms"]);

export class PolicyError extends Error {
  constructor(message, code = "REFUSED") {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

/** @returns {"read"|"write"|"send"} */
export function classifyTool(name) {
  if (SEND_TOOLS.has(name)) return "send";
  return READ_TOOLS.has(name) ? "read" : "write";
}

export const writesOn = (env) => env?.SIGNALHOUSE_WRITES === "on";
export const autopilotOn = (env) => env?.SIGNALHOUSE_ALLOW_AUTOPILOT === "on";

/**
 * Keep a call inside its tenant. A group or subgroup the tenant is pinned to is filled in when the
 * tool takes one, and a call that names a different one is refused.
 * @param {{ tool: string, args: object, schema?: object, tenant: object }} p
 */
export function scopeToolArgs({ tool, args = {}, schema, tenant }) {
  const sh = tenant?.signalhouse ?? {};
  const props = schema?.properties ?? {};
  const out = { ...args };
  for (const key of ["groupId", "subgroupId"]) {
    const pinned = sh[key];
    if (!pinned) continue;
    if (out[key] !== undefined && out[key] !== pinned) {
      throw new PolicyError(`${tool}: ${key} ${out[key]} is not this tenant's (${tenant.tenant})`, "WRONG_TENANT");
    }
    if (out[key] === undefined && key in props) out[key] = pinned;
  }
  return out;
}

/** The facts of a send, whatever the tool calls its fields. */
export function sendFacts(args = {}) {
  const raw = args.recipientPhoneNumber ?? args.recipients ?? args.to ?? [];
  const list = (Array.isArray(raw) ? raw : String(raw).split(/[,;\s]+/)).map(digits).filter(Boolean);
  return {
    from: digits(args.senderPhoneNumber ?? args.from ?? ""),
    to: list,
    text: String(args.messageBody ?? args.text ?? ""),
    media: args.mediaUrls ?? args.mediaUrl ?? null,
  };
}

/** Why a send may not go. An empty list means it may be offered for approval. */
export function sendProblems({ args, tenant }) {
  const sh = tenant?.signalhouse ?? {};
  const facts = sendFacts(args);
  const problems = [];
  if (sh.sends !== "on") problems.push(`sends are off for ${tenant?.tenant}: its tenant file says signalhouse.sends = ${JSON.stringify(sh.sends ?? "off")}`);
  if (facts.to.length !== 1) problems.push(`one recipient per call, got ${facts.to.length}: a list is a bulk send and is never sent from here`);
  const senders = (sh.senderNumbers ?? []).map(digits);
  if (!senders.length) problems.push("the tenant file lists no sender numbers");
  else if (!senders.includes(facts.from)) problems.push("the sender is not one of this tenant's numbers");
  if (!facts.text.trim()) problems.push("the message is empty");
  const banned = bannedWordsIn(facts.text);
  if (banned.length) problems.push(`the message uses a word that is never used in copy: ${banned.join(", ")}`);
  return problems;
}

// ── The AI Agents API (REST, https://docs.signalhouse.io/agents) ─────────────────────────────

const AGENT_PATH = /^\/agent(\/[A-Za-z0-9_.+-]+)*$/;
const LIST_PATHS = new Set(["/agent/profiles", "/agent/drafts", "/agent/endpoints", "/agent/pauses", "/agent/tools", "/agent/knowledge", "/agent/tenant-settings"]);

/** @returns {"read"|"write"|"send"} */
export function classifyAgentCall(method, path) {
  const m = String(method).toUpperCase();
  if (m === "GET") return "read";
  // Approving a held reply sends it to the contact.
  if (m === "POST" && /^\/agent\/drafts\/[^/]+\/approve$/.test(path)) return "send";
  return "write";
}

/**
 * Keep an agents call inside its tenant, and keep it in review mode.
 * @returns {{ query: object, body: object|undefined }}
 */
export function scopeAgentCall({ method, path, query = {}, body, tenant, env }) {
  const sh = tenant?.signalhouse ?? {};
  const m = String(method).toUpperCase();
  // A segment made only of dots ("..") would be folded away by the URL and land on another endpoint.
  if (typeof path !== "string" || !AGENT_PATH.test(path) || path.split("/").some((seg) => /^\.+$/.test(seg))) {
    throw new PolicyError(`not an agents path: ${path}`, "BAD_PATH");
  }
  if (!["GET", "POST", "PUT", "DELETE"].includes(m)) throw new PolicyError(`method not allowed: ${m}`, "BAD_METHOD");

  const q = { ...query };
  const b = body === undefined ? undefined : { ...body };

  const pin = (holder, key) => {
    const pinned = sh[key];
    if (!pinned || !holder) return;
    if (holder[key] !== undefined && holder[key] !== null && holder[key] !== pinned) {
      throw new PolicyError(`${key} ${holder[key]} is not this tenant's (${tenant.tenant})`, "WRONG_TENANT");
    }
  };
  pin(q, "groupId");
  pin(q, "subgroupId");
  pin(b, "groupId");
  pin(b, "subgroupId");

  if (m === "GET" && LIST_PATHS.has(path)) {
    if (sh.groupId && q.groupId === undefined) q.groupId = sh.groupId;
    if (sh.subgroupId && q.subgroupId === undefined) q.subgroupId = sh.subgroupId;
  }
  if (m === "POST" && b && ["/agent/profiles", "/agent/tools", "/agent/knowledge"].includes(path)) {
    if (sh.groupId && b.groupId === undefined) b.groupId = sh.groupId;
  }

  const dep = path.match(/^\/agent\/profiles\/[^/]+\/deployments\/([^/]+)$/);
  if (dep && sh.subgroupId && dep[1] !== sh.subgroupId) {
    throw new PolicyError(`subgroup ${dep[1]} is not this tenant's (${tenant.tenant})`, "WRONG_TENANT");
  }
  const bind = path.match(/^\/agent\/(?:endpoints|pauses)\/[^/]+\/([0-9]+)(?:\/[^/]+)?$/);
  if (bind && m !== "GET") {
    const senders = (sh.senderNumbers ?? []).map(digits);
    if (!senders.includes(bind[1])) throw new PolicyError("that number is not one of this tenant's numbers", "WRONG_TENANT");
  }

  if (b && !autopilotOn(env)) {
    for (const key of ["sendAuthority", "sendAuthorityOverride"]) {
      if (b[key] === "autopilot") {
        throw new PolicyError(`${key} "autopilot" lets the agent text people with nobody approving. It is refused unless SIGNALHOUSE_ALLOW_AUTOPILOT=on.`, "AUTOPILOT_LOCKED");
      }
    }
  }
  if (m === "POST" && path === "/agent/profiles" && b && b.sendAuthority === undefined) b.sendAuthority = "review";

  return { query: q, body: b };
}

/** GSM-7 or not, and how many segments a text bills as. */
export function smsSegments(text) {
  const s = String(text ?? "");
  const gsm = /^[A-Za-z0-9 \r\n@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà^{}\\[~\]|€]*$/.test(s);
  const extended = gsm ? (s.match(/[\^{}\\[~\]|€]/g) ?? []).length : 0;
  const length = gsm ? s.length + extended : [...s].reduce((n, ch) => n + (ch.codePointAt(0) > 0xffff ? 2 : 1), 0);
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  return { encoding: gsm ? "GSM-7" : "UCS-2", length, segments: length === 0 ? 0 : length <= single ? 1 : Math.ceil(length / multi) };
}

/** "SMS outbound, per segment (10DLC): $0.0065" -> 0.0065. Null when the line is not there. */
export function priceFromFeeSchedule(text, kind) {
  const re = kind === "send_mms" ? /MMS outbound[^\n$]*\$([0-9]+(?:\.[0-9]+)?)/i : /SMS outbound[^\n$]*\$([0-9]+(?:\.[0-9]+)?)/i;
  const m = String(text ?? "").match(re);
  return m ? Number(m[1]) : null;
}
