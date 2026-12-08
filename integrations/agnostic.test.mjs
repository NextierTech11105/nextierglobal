// This folder is public and installs for any client. So nothing in it may name one:
// no real phone number, no workspace or account id, no key, no token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { bannedWordsIn } from "./lib/util.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(["tenants-local", ".atlas", "node_modules"]);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

const RULES = [
  // 555-01xx is the range set aside for examples.
  { name: "a real US phone number", re: /\b1[2-9]\d{9}\b/g, allow: (m) => /^1555010\d{4}$/.test(m) },
  { name: "a workspace id", re: /\bteam_[0-9A-Za-z]{8,}\b/g },
  { name: "a signed token", re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g },
  { name: "a vendor key", re: /\b(sk-[A-Za-z0-9]{20,}|apify_api_[A-Za-z0-9]{10,}|de_live_[A-Za-z0-9]{10,}|pplx-[A-Za-z0-9]{20,})\b/g },
  { name: "a database address with a password", re: /postgres(?:ql)?:\/\/[^\s:@/"'`]+:[^\s@/"'`]{6,}@(?!h[/"'`]|db\.example|localhost|127\.0\.0\.1)/g },
];

test("no file names a client, a number, an account or a key", () => {
  const hits = [];
  for (const file of files(ROOT)) {
    const text = readFileSync(file, "utf8");
    for (const rule of RULES) {
      for (const m of text.matchAll(rule.re)) {
        if (rule.allow?.(m[0])) continue;
        hits.push(`${relative(ROOT, file)}: ${rule.name}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("copy that ships never uses a banned word", () => {
  const map = readFileSync(join(ROOT, "content", "map.json"), "utf8");
  assert.deepEqual(bannedWordsIn(map), []);
});

test("real tenant files and the approval log can never be committed", () => {
  const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8").split(/\r?\n/);
  for (const line of ["tenants-local/", ".atlas/", "*.env"]) assert.ok(ignore.includes(line), `${line} is in .gitignore`);
});
