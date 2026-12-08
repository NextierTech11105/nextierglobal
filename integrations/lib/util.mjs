// Shared helpers. No dependencies. Node 18+.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

/** A tenant slug: lowercase letters, digits, hyphens. It is the only thing that varies per client. */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/;

export function assertSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw new Error(
      `tenant slug must match ${SLUG_RE} (got ${JSON.stringify(slug)})`,
    );
  }
  return slug;
}

/** The slug as a Postgres identifier (hyphens become underscores). Safe to put in SQL after assertSlug. */
export function dbIdent(slug) {
  return assertSlug(slug).replace(/-/g, "_");
}

/** The slug as an environment variable suffix: my-client -> MY_CLIENT. */
export function envSuffix(slug) {
  return assertSlug(slug).replace(/-/g, "_").toUpperCase();
}

/** --flag value, --flag=value, --bool. Everything else is positional. */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

/** RFC 4180 CSV to an array of objects keyed by the header row. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const filled = rows.filter((r) => r.some((v) => v.trim() !== ""));
  if (!filled.length) return [];
  const header = filled[0].map((h) => h.trim());
  return filled.slice(1).map((r) => {
    const o = {};
    header.forEach((h, i) => (o[h] = (r[i] ?? "").trim()));
    return o;
  });
}

export function toCsv(rows, headers) {
  const esc = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return (
    [headers.join(","), ...rows.map((r) => headers.map((h) => esc(r[h])).join(","))].join("\n") +
    "\n"
  );
}

export function appendJsonl(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Keys sorted at every level, so the same record always hashes the same. */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Digits only. "+1 (555) 010-0000" -> "15550100000". */
export function digits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

/** Words that never appear in copy this toolkit prepares. */
export const BANNED_COPY_WORDS = ["free"];

export function bannedWordsIn(text) {
  const found = [];
  for (const w of BANNED_COPY_WORDS) {
    if (new RegExp(`\\b${w}\\b`, "i").test(String(text ?? ""))) found.push(w);
  }
  return found;
}

export const nowIso = () => new Date().toISOString();
