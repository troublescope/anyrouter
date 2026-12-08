import { discoverPrefixedModels } from "./catalog";
import { hashRouterKey } from "./credentials";
import type { EncryptedCredential } from "./credentials";
import type { ProviderName } from "./providers/types";

export interface RouteTarget {
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  upstream_model: string;
  credential: EncryptedCredential | null;
}

type RouteRow = { [Key in keyof Omit<RouteTarget, "credential">]: RouteTarget[Key] | null } & {
  iv: string | null;
  ciphertext: string | null;
};

export async function findRouterKey(db: D1Database, authorization: string | undefined): Promise<string | null> {
  const token = authorization?.match(/^Bearer +(ar_[0-9a-f]{64})$/i)?.[1];
  if (!token) return null;
  const hash = await hashRouterKey(token);
  return db.prepare(`SELECT id FROM router_keys
    WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > unixepoch())`)
    .bind(hash).first<string>("id");
}

export async function listModels(env: Env) {
  const [{ results }, discovered] = await Promise.all([
    env.DB.prepare(`SELECT m.id, m.created_at AS created FROM models m
      WHERE m.enabled = 1 AND EXISTS (
        SELECT 1 FROM model_routes r JOIN provider_accounts a ON a.id = r.account_id
        WHERE r.model_id = m.id AND a.enabled = 1
      ) ORDER BY m.id`).all<{ id: string; created: number }>(),
    discoverPrefixedModels(env),
  ]);
  const combos = results.map((model) => ({ ...model, object: "model" as const, owned_by: "anyrouter" }));
  const comboIds = new Set(combos.map((model) => model.id));
  const autoEntry = !comboIds.has("auto") && discovered.length
    ? [{ id: "auto", object: "model" as const, created: Math.floor(Date.now() / 1000), owned_by: "anyrouter" }]
    : [];
  if (autoEntry.length) comboIds.add("auto");
  return [...combos, ...autoEntry, ...discovered.filter((model) => !comboIds.has(model.id))];
}

export async function findTargets(db: D1Database, model: string): Promise<RouteTarget[] | null> {
  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, r.upstream_model, k.iv, k.ciphertext
    FROM models m
    LEFT JOIN model_routes r ON r.model_id = m.id
    LEFT JOIN provider_accounts a ON a.id = r.account_id AND a.enabled = 1
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE m.id = ? AND m.enabled = 1 ORDER BY r.priority`).bind(model).all<RouteRow>();
  if (!results.length) return null;
  return results.flatMap(({ account_id, provider, secret_ref, upstream_model, iv, ciphertext }) =>
    account_id && provider && secret_ref && upstream_model ? [{
      account_id, provider, secret_ref, upstream_model, credential: iv && ciphertext ? { iv, ciphertext } : null,
    }] : []);
}

export function readProviderKeys(secret: string | undefined): ReadonlyMap<string, string> {
  if (!secret) return new Map();
  const keys: unknown = JSON.parse(secret);
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) throw new Error("Invalid provider keys configuration");
  const entries = new Map<string, string>();
  for (const [ref, value] of Object.entries(keys)) {
    if (typeof value !== "string") throw new Error("Invalid provider key value");
    if (value.trim()) entries.set(ref, value.trim());
  }
  return entries;
}
