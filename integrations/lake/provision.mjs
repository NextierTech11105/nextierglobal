#!/usr/bin/env node
// Give one tenant its walled place in a Postgres cluster: a database, a login that can reach
// only that database, and the atlas schema pinned to the tenant.
//
//   node lake/provision.mjs --tenant <slug>            what it would do (nothing is changed)
//   node lake/provision.mjs --tenant <slug> --go       do it
//
// Reads from the environment, never from the command line:
//   PG_ADMIN_URL         a login allowed to create databases and roles
//   LAKE_ROLE_PASSWORD   the password to give the tenant's login (keep it in your secret store)
//
// If the tenant's database already exists (a copy of a master lake made by your own lake tooling),
// it is adopted: the schema and the login are added, and who else may connect is left as it was
// unless --lock-public is given.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertSlug, dbIdent, parseArgs } from "../lib/util.mjs";
import { lit, psql, retarget } from "./psql.mjs";

export const lakeNames = (slug) => ({ database: `${dbIdent(slug)}_lake`, role: `${dbIdent(slug)}_atlas` });

export function schemaSql(slug) {
  const { role } = lakeNames(slug);
  const template = readFileSync(new URL("./sql/atlas-schema.sql", import.meta.url), "utf8");
  return template.replaceAll("{{tenant}}", assertSlug(slug)).replaceAll("{{role}}", role);
}

export function plan(slug) {
  const { database, role } = lakeNames(slug);
  return [
    `login "${role}": created if missing, password set from LAKE_ROLE_PASSWORD`,
    `database "${database}": created if missing (an existing one is adopted, its data untouched)`,
    `on a database this run creates: nobody but "${role}" and the admin may connect`,
    `schema "atlas" in "${database}": tenant pinned to "${slug}", read + add only for "${role}"`,
  ];
}

/**
 * @param {{ adminUrl: string, slug: string, password: string, lockPublic?: boolean, run?: typeof psql }} p
 * @returns {{ database: string, role: string, created: boolean, url: string }} url is the tenant's own address
 */
export function provision({ adminUrl, slug, password, lockPublic = false, run = psql }) {
  assertSlug(slug);
  if (!password || password.length < 12) throw new Error("LAKE_ROLE_PASSWORD must be at least 12 characters");
  const { database, role } = lakeNames(slug);

  run(
    adminUrl,
    `do $do$ begin
       if not exists (select 1 from pg_roles where rolname = ${lit(role)}) then
         create role ${role} login;
       end if;
     end $do$;
     alter role ${role} login password ${lit(password)};`,
  );

  const exists = run(adminUrl, `select 1 from pg_database where datname = ${lit(database)};`).out === "1";
  if (!exists) run(adminUrl, `create database ${database};`);
  if (!exists || lockPublic) run(adminUrl, `revoke all on database ${database} from public;`);
  run(adminUrl, `grant connect on database ${database} to ${role};`);

  const inDb = retarget(adminUrl, { database });
  if (!exists) run(inDb, `revoke create on schema public from public;`);
  run(inDb, schemaSql(slug));

  return { database, role, created: !exists, url: retarget(adminUrl, { database, user: role, password }) };
}

/** Remove a tenant's database and login. Used by the tests on throwaway tenants. */
export function unprovision({ adminUrl, slug, run = psql }) {
  const { database, role } = lakeNames(slug);
  run(adminUrl, `drop database if exists ${database} with (force);`);
  run(adminUrl, `drop role if exists ${role};`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flags = parseArgs(process.argv.slice(2));
  try {
    const slug = assertSlug(flags.tenant);
    if (!flags.go) {
      console.log(["DRY RUN. Nothing is changed. With --go this would:", ...plan(slug).map((l) => `  - ${l}`)].join("\n"));
    } else {
      const adminUrl = process.env.PG_ADMIN_URL;
      if (!adminUrl) throw new Error("PG_ADMIN_URL is not set");
      const r = provision({ adminUrl, slug, password: process.env.LAKE_ROLE_PASSWORD, lockPublic: Boolean(flags["lock-public"]) });
      console.log(JSON.stringify({ tenant: slug, database: r.database, role: r.role, created: r.created, adopted: !r.created }, null, 2));
    }
  } catch (err) {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  }
}
