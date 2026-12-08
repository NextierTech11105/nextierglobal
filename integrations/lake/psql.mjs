// Talk to Postgres through the psql program, so this toolkit has no packages to install.
// The password travels in the child process's environment and the SQL on its standard input:
// neither appears in the command line.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

export function connEnv(url) {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("a database address starts with postgres://");
  const env = {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || "postgres",
    PGCONNECT_TIMEOUT: "15",
    PGAPPNAME: "nextier-integrations",
  };
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

/** The same address with another database and/or another login. */
export function retarget(url, { database, user, password } = {}) {
  const u = new URL(url);
  if (database !== undefined) u.pathname = `/${encodeURIComponent(database)}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

export const databaseOf = (url) => decodeURIComponent(new URL(url).pathname.slice(1));

/** Never let an address with its password reach a message. */
const scrub = (text, url) => {
  let out = String(text ?? "");
  try {
    const pw = decodeURIComponent(new URL(url).password);
    if (pw) out = out.split(pw).join("***");
  } catch {
    /* not an address */
  }
  return out.trim();
};

/**
 * Run SQL. Returns { ok, out, err }. Throws on failure unless allowFail is set.
 * @param {string} url @param {string} sql @param {{ allowFail?: boolean, spawn?: typeof spawnSync }} [opts]
 */
export function psql(url, sql, { allowFail = false, spawn = spawnSync } = {}) {
  const r = spawn("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: `set standard_conforming_strings = on;\n${sql}\n`,
    env: { ...process.env, ...connEnv(url) },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    throw new Error(r.error.code === "ENOENT" ? "psql is not installed on this machine (it ships with the PostgreSQL client)" : scrub(r.error.message, url));
  }
  const res = { ok: r.status === 0, out: String(r.stdout ?? "").trim(), err: scrub(r.stderr, url) };
  if (!res.ok && !allowFail) throw new Error(res.err || `psql ended with status ${r.status}`);
  return res;
}

/** A text value for SQL. */
export function lit(value) {
  const s = String(value);
  if (s.includes("\0")) throw new Error("a value holds a NUL byte");
  return `'${s.replace(/'/g, "''")}'`;
}

/** A JSON value for SQL, dollar-quoted under a tag that cannot occur in the value. */
export function jsonLit(value) {
  const text = JSON.stringify(value);
  let tag;
  do tag = `j${randomBytes(6).toString("hex")}`;
  while (text.includes(`$${tag}$`));
  return `$${tag}$${text}$${tag}$::jsonb`;
}
