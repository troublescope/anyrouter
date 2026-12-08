import { decryptCredential } from "./credentials";
import { adapters } from "./providers";
import { noteFreePiClientVersion } from "./providers/freepi";
import type { ProviderName } from "./providers/types";
import { readProviderKeys } from "./storage";
import type { RouteTarget } from "./storage";

const CATALOG_FRESH_TTL_MS = 60 * 60 * 1000; // 1 hour fresh cache
const CATALOG_KV_TTL_SECONDS = 7 * 24 * 60 * 60; // Keep stale fallback in KV for 7 days

export interface CatalogModelMeta {
  id: string;
  contextLength?: number;
  promptPricePerM?: number;
  completionPricePerM?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
}

interface CachedCatalogEntry {
  ids: string[];
  meta?: Record<string, Omit<CatalogModelMeta, "id">>;
  fetchedAt: number;
}

interface AccountCredentialRow {
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  iv: string | null;
  ciphertext: string | null;
}

export interface ListedModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

function toPricePerM(raw: unknown): number | undefined {
  const num = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(num) || num < 0) return undefined;
  // OpenRouter pricing is USD per token (e.g. "0.00000015"); convert to USD per 1M tokens.
  return Math.round(num * 1_000_000 * 10000) / 10000;
}

export function parseProviderModelMeta(payload: unknown): {
  ids: string[];
  meta: Record<string, Omit<CatalogModelMeta, "id">>;
} {
  if (!payload || typeof payload !== "object") return { ids: [], meta: {} };
  const record = payload as { data?: unknown; models?: unknown };
  const items: unknown[] = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : record.models && typeof record.models === "object"
        ? Object.entries(record.models as Record<string, unknown>).map(([id, val]) =>
            val && typeof val === "object" ? { id, ...(val as Record<string, unknown>) } : { id },
          )
        : [];
  const ids: string[] = [];
  const meta: Record<string, Omit<CatalogModelMeta, "id">> = {};
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.unavailable === true) continue;
    if (typeof entry.id !== "string" || !entry.id.trim()) continue;
    const id = entry.id.trim();
    ids.push(id);

    const ctx = typeof entry.context_length === "number" && entry.context_length > 0
      ? entry.context_length
      : typeof entry.context_window === "number" && entry.context_window > 0
        ? entry.context_window
        : undefined;
    const pricing = entry.pricing && typeof entry.pricing === "object" ? (entry.pricing as Record<string, unknown>) : undefined;
    const promptPricePerM = pricing ? toPricePerM(pricing.prompt) : undefined;
    const completionPricePerM = pricing ? toPricePerM(pricing.completion) : undefined;
    const supportedParams = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
    const supportsTools = supportedParams ? supportedParams.includes("tools") : undefined;
    const arch = entry.architecture && typeof entry.architecture === "object" ? (entry.architecture as Record<string, unknown>) : undefined;
    const inputMods = Array.isArray(arch?.input_modalities) ? arch.input_modalities : undefined;
    const supportsVision = inputMods ? inputMods.includes("image") : undefined;

    if (
      ctx !== undefined ||
      promptPricePerM !== undefined ||
      completionPricePerM !== undefined ||
      supportsTools !== undefined ||
      supportsVision !== undefined
    ) {
      meta[id] = {
        ...(ctx !== undefined ? { contextLength: ctx } : {}),
        ...(promptPricePerM !== undefined ? { promptPricePerM } : {}),
        ...(completionPricePerM !== undefined ? { completionPricePerM } : {}),
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
      };
    }
  }
  return { ids, meta };
}

export function parseProviderModelIds(payload: unknown): string[] {
  return parseProviderModelMeta(payload).ids;
}

/**
 * Apply the per-account model selection (provider_models): no rows = every
 * catalog model active; rows exist = only enabled rows are active.
 */
async function filterSelectedModels(db: D1Database, accountId: string, ids: string[]): Promise<string[]> {
  const { results } = await db.prepare("SELECT model_id, enabled FROM provider_models WHERE account_id = ?")
    .bind(accountId).all<{ model_id: string; enabled: number }>().catch(() => ({ results: [] as { model_id: string; enabled: number }[] }));
  if (!results.length) return ids;
  const enabled = new Set(results.filter((r) => r.enabled === 1).map((r) => r.model_id));
  return ids.filter((id) => enabled.has(id));
}

export async function invalidateAccountModelCache(env: Env, provider: string, accountId: string): Promise<void> {
  await Promise.all([
    env.SEARCH_CACHE.delete(`catalog:v2:${provider}:${accountId}`).catch(() => {}),
    env.SEARCH_CACHE.delete(`catalog:v1:${provider}:${accountId}`).catch(() => {}),
  ]);
}

async function fetchAccountModels(
  env: Env,
  row: AccountCredentialRow,
  apiKey: string,
  forceRefresh = false,
): Promise<{ ids: string[]; meta: Record<string, Omit<CatalogModelMeta, "id">>; stale: boolean }> {
  const adapter = adapters[row.provider];
  if (!adapter?.models) return { ids: [], meta: {}, stale: false };
  const cacheKey = `catalog:v2:${row.provider}:${row.account_id}`;
  const cached = await env.SEARCH_CACHE.get<CachedCatalogEntry>(cacheKey, "json").catch(() => null);
  if (!forceRefresh && cached && Array.isArray(cached.ids) && Date.now() - cached.fetchedAt < CATALOG_FRESH_TTL_MS) {
    return {
      ids: await filterSelectedModels(env.DB, row.account_id, cached.ids),
      meta: cached.meta ?? {},
      stale: false,
    };
  }

  const { url, headers, method = "GET", body: reqBody } = await adapter.models(apiKey);
  try {
    const res = await fetch(url, {
      method,
      headers,
      ...(reqBody !== undefined ? { body: reqBody } : {}),
      signal: AbortSignal.timeout(5_000),
      redirect: "follow",
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(JSON.stringify({
        message: "provider_models_failed",
        provider: row.provider,
        accountId: row.account_id,
        method,
        url,
        modelId: null,
        status: res.status,
        body: body.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]").slice(0, 300),
      }));
      if (cached && Array.isArray(cached.ids)) {
        return {
          ids: await filterSelectedModels(env.DB, row.account_id, cached.ids),
          meta: cached.meta ?? {},
          stale: true,
        };
      }
      return { ids: [], meta: {}, stale: false };
    }
    const payload: unknown = await res.json();
    // /client-version also carries the current CLI version and cost arm FreePi requests must echo.
    if (row.provider === "freepi") noteFreePiClientVersion(payload, apiKey);
    const { ids, meta } = parseProviderModelMeta(payload);
    if (ids.length) {
      const entry: CachedCatalogEntry = { ids, meta, fetchedAt: Date.now() };
      await env.SEARCH_CACHE.put(cacheKey, JSON.stringify(entry), { expirationTtl: CATALOG_KV_TTL_SECONDS }).catch(() => {});
    }
    return { ids: await filterSelectedModels(env.DB, row.account_id, ids), meta, stale: false };
  } catch {
    if (cached && Array.isArray(cached.ids)) {
      return {
        ids: await filterSelectedModels(env.DB, row.account_id, cached.ids),
        meta: cached.meta ?? {},
        stale: true,
      };
    }
    return { ids: [], meta: {}, stale: false };
  }
}

export async function discoverPrefixedModelsWithMeta(
  env: Env,
  options: { forceRefresh?: boolean } = {},
): Promise<{
  models: ListedModel[];
  staleProviders: string[];
  modelMetadata: Record<string, Omit<CatalogModelMeta, "id">>;
}> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow>();
  if (!results.length) return { models: [], staleProviders: [], modelMetadata: {} };

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const staleSet = new Set<string>();
  const modelMetadata: Record<string, Omit<CatalogModelMeta, "id">> = {};
  const discovered = await Promise.all(results.map(async (row) => {
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return [];
    }
    if (!apiKey) return [];
    const { ids, meta, stale } = await fetchAccountModels(env, row, apiKey, Boolean(options.forceRefresh));
    if (stale) staleSet.add(row.provider);
    for (const id of ids) {
      const m = meta[id];
      if (m) modelMetadata[`${row.provider}/${id}`] = m;
    }
    return ids.map((id) => ({ provider: row.provider, id: `${row.provider}/${id}` }));
  }));

  const seen = new Set<string>();
  const created = Math.floor(Date.now() / 1000);
  const models: ListedModel[] = [];
  for (const group of discovered) {
    for (const item of group) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({ id: item.id, object: "model", created, owned_by: item.provider });
    }
  }
  return { models, staleProviders: [...staleSet], modelMetadata };
}

export async function discoverPrefixedModels(env: Env): Promise<ListedModel[]> {
  const { models } = await discoverPrefixedModelsWithMeta(env);
  return models;
}

export async function findPrefixedTargets(db: D1Database, model: string): Promise<RouteTarget[] | null> {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  const prefix = model.slice(0, slash);
  if (!(prefix in adapters)) return null;
  const upstreamModel = model.slice(slash + 1);

  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.provider = ? AND a.enabled = 1 ORDER BY a.created_at, a.id`).bind(prefix).all<AccountCredentialRow>();
  if (!results.length) return null;

  // Per-account model selection gates prefixed routing too: an account with
  // selection rows only serves its enabled models (combos are unaffected).
  const accountIds = results.map((r) => r.account_id);
  const placeholders = accountIds.map(() => "?").join(", ");
  const { results: selection } = await db.prepare(
    `SELECT account_id, model_id, enabled FROM provider_models WHERE account_id IN (${placeholders})`,
  ).bind(...accountIds).all<{ account_id: string; model_id: string; enabled: number }>()
    .catch(() => ({ results: [] as { account_id: string; model_id: string; enabled: number }[] }));
  const selectedByAccount = new Map<string, Set<string>>();
  for (const row of selection) {
    if (!selectedByAccount.has(row.account_id)) selectedByAccount.set(row.account_id, new Set());
    if (row.enabled === 1) selectedByAccount.get(row.account_id)!.add(row.model_id);
  }
  const gated = results.filter((r) => {
    const enabled = selectedByAccount.get(r.account_id);
    return !enabled || enabled.has(upstreamModel);
  });
  if (!gated.length) return null;

  return gated.map(({ account_id, provider, secret_ref, iv, ciphertext }) => ({
    account_id,
    provider,
    secret_ref,
    upstream_model: upstreamModel,
    credential: iv && ciphertext ? { iv, ciphertext } : null,
  }));
}

function pickAutoModelForAccount(provider: ProviderName, ids: string[]): string | undefined {
  if (!ids.length) return undefined;
  const preferred = provider === "openrouter"
    ? ids.find((id) => id.endsWith(":free") && !id.includes("guard") && !id.includes("embed"))
    : ids.find((id) => /flash|mini|auto|sonnet|gpt-4o/i.test(id) && !/embed|tts|whisper|image/i.test(id));
  return preferred ?? ids.find((id) => !/embed|tts|whisper|image|moderation/i.test(id)) ?? ids[0];
}

/**
 * Resolves either the virtual `"auto"` combo (one top model per enabled account)
 * or an unprefixed model name matched across all enabled accounts' catalogs.
 */
export async function findAutoTargets(env: Env, model: string): Promise<RouteTarget[] | null> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow>();
  if (!results.length) return null;

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const targets: RouteTarget[] = [];
  await Promise.all(results.map(async (row) => {
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return;
    }
    if (!apiKey) return;
    const { ids } = await fetchAccountModels(env, row, apiKey);
    if (!ids.length) return;

    const matched = model === "auto"
      ? pickAutoModelForAccount(row.provider, ids)
      : ids.find((id) => id === model) ?? ids.find((id) => id.endsWith(`/${model}`));
    if (!matched) return;

    targets.push({
      account_id: row.account_id,
      provider: row.provider,
      secret_ref: row.secret_ref,
      upstream_model: matched,
      credential: row.iv && row.ciphertext ? { iv: row.iv, ciphertext: row.ciphertext } : null,
    });
  }));

  return targets.length ? targets.slice(0, 8) : null;
}
