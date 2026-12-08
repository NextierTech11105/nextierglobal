// The approval gate and the log.
//
// A write is never run by the call that asks for it. Asking stores the request and prints what
// would happen. A person reads it and runs `confirm <token> --approved-by <name>`. One token runs
// one call, once, within 15 minutes. The log line is written BEFORE the call goes out, then again
// with what came back, so a call that was made can never be missing from the log.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { appendJsonl, nowIso, sha256, stableJson } from "../lib/util.mjs";
import { PolicyError } from "./policy.mjs";

export const TOKEN_TTL_MS = 15 * 60 * 1000;

const pendingDir = (stateDir) => join(stateDir, "pending");
const requestHash = (r) => sha256(stableJson({ tenant: r.tenant, kind: r.kind, target: r.target, args: r.args }));

export function logFile(stateDir, at = new Date()) {
  return join(stateDir, "log", `signalhouse-${at.toISOString().slice(0, 7)}.jsonl`);
}

/** One line per event. Never holds a key. */
export function audit(stateDir, entry) {
  const line = { at: nowIso(), ...entry };
  appendJsonl(logFile(stateDir), line);
  return line;
}

export function createPending({ stateDir, tenant, kind, target, args, preview, now = Date.now() }) {
  const token = randomBytes(6).toString("hex");
  const record = { token, tenant, kind, target, args, preview, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + TOKEN_TTL_MS).toISOString() };
  record.hash = requestHash(record);
  mkdirSync(pendingDir(stateDir), { recursive: true });
  writeFileSync(join(pendingDir(stateDir), `${token}.json`), JSON.stringify(record, null, 2), "utf8");
  return record;
}

/** Take a request out of the queue. It can be taken once. */
export function takePending({ stateDir, token, now = Date.now() }) {
  if (!/^[a-f0-9]{12}$/.test(String(token))) throw new PolicyError("that is not an approval token", "BAD_TOKEN");
  const file = join(pendingDir(stateDir), `${token}.json`);
  if (!existsSync(file)) throw new PolicyError("no request is waiting under that token (already used, or never made)", "NO_SUCH_TOKEN");
  const record = JSON.parse(readFileSync(file, "utf8"));
  rmSync(file);
  if (now > Date.parse(record.expiresAt)) throw new PolicyError("that approval expired: ask again", "EXPIRED");
  if (record.hash !== requestHash(record)) throw new PolicyError("the stored request was changed after it was shown: ask again", "TAMPERED");
  return record;
}

/** A message id, wherever the answer keeps it. */
export function messageIdFrom(result) {
  const s = result?.structured ?? result?.body ?? {};
  const direct = s?.messageId ?? s?.sentMessageId ?? s?.id ?? s?.data?.messageId;
  if (typeof direct === "string" && direct) return direct;
  const m = String(result?.text ?? "").match(/\b[a-f0-9]{24}\b/i);
  return m ? m[0] : null;
}
