import { isCustomProviderType, type ComboStrategy, type ModelMetadata } from "./admin/contracts";
import type { RouterHop } from "./api/hop";
import { discoverPrefixedModelsWithMeta, type ListedModel } from "./catalog";
import { CredentialCache, hashRouterKey, invalidateImportedKeys } from "./credentials";
import type { EncryptedCredential } from "./credentials";
import { customModelMetadata, findCustomModel, readCustomProvider } from "./providers/custom";
import type { ProviderName } from "./providers/types";

export interface RouteTarget {
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  upstream_model: string;
  priority: number;
  weight: number;
  metadata?: ModelMetadata;
  custom_config: string | null;
  credential: EncryptedCredential | null;
}

type RouteRow = { [Key in keyof Omit<RouteTarget, "credential" | "metadata">]: RouteTarget[Key] | null } & {
  strategy: ComboStrategy;
  iv: string | null;
  ciphertext: string | null;
};

const keyEncoder = new TextEncoder();

export interface RouterKeyIdentity {
  id: string;
  /** null = unrestricted; array = client-visible model ids this key may use. */
  allowedModels: string[] | null;
}

/** Parse the stored scope JSON; a corrupt value denies everything (fail closed). */
export function parseAllowedModels(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

export async function findRouterKey(
  db: D1Database, authorization: string | undefined, apiKey?: string,
): Promise<RouterKeyIdentity | null> {
  const bearer = authorization?.match(/^Bearer +(ar_[0-9a-f]{64})$/i)?.[1];
  const headerKey = apiKey?.match(/^(ar_[0-9a-f]{64})$/i)?.[1];
  if ((authorization !== undefined && !bearer) || (apiKey !== undefined && !headerKey)) return null;
  // Parsed keys are fixed-length ASCII. Compare both without an early-exit string check.
  if (bearer && headerKey && !crypto.subtle.timingSafeEqual(keyEncoder.encode(bearer), keyEncoder.encode(headerKey))) return null;
  const token = bearer ?? headerKey;
  if (!token) return null;
  const hash = await hashRouterKey(token);
  const row = await db.prepare(`SELECT id, allowed_models FROM router_keys
    WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > unixepoch())`)
    .bind(hash).first<{ id: string; allowed_models: string | null }>();
  if (!row) return null;
  return { id: row.id, allowedModels: parseAllowedModels(row.allowed_models) };
}

export async function listModels(env: Env, routerHop?: RouterHop) {
  type Capability = "tools" | "vision" | "reasoning";
  type ComboModel = ListedModel & { context_length?: number; capabilities?: Partial<Record<Capability, boolean>> };
  const [{ results }, { models: discovered, accountMetadata, modelMetadata }] = await Promise.all([
    env.DB.prepare(`SELECT m.id, m.created_at AS created, a.id AS account_id, r.upstream_model
      FROM models m JOIN model_routes r ON r.model_id = m.id JOIN provider_accounts a ON a.id = r.account_id
      WHERE m.enabled = 1 AND a.enabled = 1 ORDER BY m.id`)
      .all<{ id: string; created: number; account_id: string; upstream_model: string }>(),
    discoverPrefixedModelsWithMeta(env, { routerHop }),
  ]);
  function includeMetadata(model: ComboModel, meta?: ModelMetadata) {
    if (!meta) return model;
    if (meta.contextLength !== undefined) model.context_length = Math.min(model.context_length ?? Infinity, meta.contextLength);
    for (const [flag, value] of [["tools", meta.supportsTools], ["vision", meta.supportsVision], ["reasoning", meta.supportsReasoning]] as const) {
      if (value !== undefined) {
        const flags = model.capabilities ??= {};
        flags[flag] = (flags[flag] ?? true) && value;
      }
    }
    return model;
  }
  const byId = new Map<string, ComboModel>();
  for (const { id, created, account_id, upstream_model } of results) {
    let combo = byId.get(id);
    if (!combo) byId.set(id, combo = { id, created, object: "model", owned_by: "anyrouter" });
    const catalog = accountMetadata.get(account_id);
    if (catalog && Object.hasOwn(catalog, upstream_model)) includeMetadata(combo, catalog[upstream_model]);
  }
  const combos = [...byId.values()];
  const comboIds = new Set(byId.keys());
  const autoEntry = !comboIds.has("auto") && discovered.length
    ? [{ id: "auto", object: "model" as const, created: Math.floor(Date.now() / 1000), owned_by: "anyrouter" }]
    : [];
  if (autoEntry.length) comboIds.add("auto");
  return [...combos, ...autoEntry, ...discovered.filter((model) => !comboIds.has(model.id)).map((model) =>
    isCustomProviderType(model.owned_by) ? includeMetadata(model, modelMetadata[model.id]) : model)];
}

export async function findTargets(db: D1Database, model: string): Promise<{ strategy: ComboStrategy; targets: RouteTarget[] } | null> {
  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, r.upstream_model,
    r.priority, r.weight, m.strategy, k.iv, k.ciphertext, a.custom_config
    FROM models m
    LEFT JOIN model_routes r ON r.model_id = m.id
    LEFT JOIN provider_accounts a ON a.id = r.account_id AND a.enabled = 1
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE m.id = ? AND m.enabled = 1 ORDER BY a.id IS NULL, r.priority, a.id, r.upstream_model LIMIT 8`).bind(model).all<RouteRow>();
  if (!results.length) return null;
  const seen = new Set<string>();
  const targets: RouteTarget[] = results.flatMap(({ account_id, provider, secret_ref, upstream_model, priority, weight, iv, ciphertext, custom_config }) => {
    if (!account_id || !provider || !secret_ref || !upstream_model || priority === null || weight === null) return [];
    const model = custom_config && findCustomModel(readCustomProvider(custom_config), upstream_model);
    const resolvedModel = model ? model.id : upstream_model;
    const key = JSON.stringify([account_id, resolvedModel]);
    if (seen.has(key)) return []; // A combo could contain both a model ID and its custom alias.
    seen.add(key);
    return [{
      account_id, provider, secret_ref, upstream_model: resolvedModel, priority, weight, custom_config,
      metadata: model ? customModelMetadata(model) : undefined,
      credential: iv && ciphertext ? { iv, ciphertext } : null,
    }];
  });
  return { strategy: results[0]!.strategy, targets };
}

const providerKeysCache = new CredentialCache<ReadonlyMap<string, string>>();

export function invalidateProviderCredentialCaches(): void {
  invalidateImportedKeys();
  providerKeysCache.clear();
}

export function readProviderKeys(secret: string | undefined): ReadonlyMap<string, string> {
  if (!secret) {
    providerKeysCache.clear();
    return new Map();
  }
  const cached = providerKeysCache.get(secret);
  if (cached) return cached;
  const keys: unknown = JSON.parse(secret);
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) throw new Error("Invalid provider keys configuration");
  const entries = new Map<string, string>();
  for (const [ref, value] of Object.entries(keys)) {
    if (typeof value !== "string") throw new Error("Invalid provider key value");
    if (value.trim()) entries.set(ref, value.trim());
  }
  providerKeysCache.set(secret, entries);
  return entries;
}
