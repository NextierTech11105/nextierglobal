// One file per tenant says what that tenant may touch. Real tenant files stay out of git.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSlug, envSuffix } from "./util.mjs";

export const INTEGRATIONS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where real tenant files live. Default: integrations/tenants-local (ignored by git). */
export const tenantsDir = (env = process.env) => resolve(env.NEXTIER_TENANTS_DIR ?? join(INTEGRATIONS_ROOT, "tenants-local"));

/** Where approvals and logs live. Default: integrations/.atlas (ignored by git). */
export const stateDir = (env = process.env) => resolve(env.NEXTIER_STATE_DIR ?? join(INTEGRATIONS_ROOT, ".atlas"));

export const tenantFile = (slug, env = process.env) => join(tenantsDir(env), assertSlug(slug), "tenant.json");

export function loadTenant(slug, env = process.env) {
  const file = tenantFile(slug, env);
  if (!existsSync(file)) {
    throw new Error(`no tenant file for "${slug}" at ${file}. Create it with: node onboarding/onboard.mjs --tenant ${slug} ...`);
  }
  const tenant = JSON.parse(readFileSync(file, "utf8"));
  if (tenant.tenant !== slug) throw new Error(`${file} says tenant "${tenant.tenant}", not "${slug}"`);
  return tenant;
}

/** The names of the environment variables a tenant's secrets are read from. Never the values. */
export function defaultEnvNames(slug) {
  const s = envSuffix(slug);
  return { signalhouseKeyEnv: `SIGNALHOUSE_API_KEY_${s}`, lakeUrlEnv: `LAKE_URL_${s}` };
}

export function signalhouseKey(tenant, env = process.env) {
  const name = tenant?.signalhouse?.keyEnv;
  if (!name) throw new Error(`tenant ${tenant?.tenant} has no signalhouse.keyEnv`);
  const value = env[name];
  if (!value) throw new Error(`the environment variable ${name} is not set (the key for tenant ${tenant.tenant})`);
  return value;
}
