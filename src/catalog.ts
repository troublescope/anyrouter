import { counted } from './operations';
import { acceptsEffort } from './reasoning';
import { isCustomProviderType, type ModelMetadata } from "./admin/contracts";
import { routedProviderHeaders, type RouterHop } from "./api/hop";
import { decryptCredential } from "./credentials";
import { adapters } from "./providers";
import { accountPrefix, customNames, namesByPrefix } from "./custom-models";
import { customModelMetadata, findCustomModel, readCustomProvider } from "./providers/custom";
import { noteFreePiClientVersion } from "./providers/freepi";
import { isRecord, type ProviderName } from "./providers/types";
import { readProviderKeys } from "./storage";
import { redactUpstreamError } from "./redact";
import { classifyOffering, defaultFilterSettings, type CatalogFilterSettings } from "./model-caps";
import type { RouteTarget } from "./storage";

/** Re-fetch and re-classify one account's catalog outside the request path
 * (cron). Returns whether a fresh catalog was stored. */
export async function refreshCatalogBatch(env: Env, accountId: string, provider: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext, a.custom_config, a.proxy_url FROM provider_accounts a LEFT JOIN provider_credentials k ON k.account_id = a.id WHERE a.id = ? AND a.enabled = 1",
  ).bind(accountId).first<AccountCredentialRow>();
  if (!row) return false;
  let apiKey: string | undefined;
  try {
    apiKey = row.iv && row.ciphertext
      ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
      : readProviderKeys(env.PROVIDER_API_KEYS).get(row.secret_ref);
  } catch {
    return false;
  }
  if (!apiKey || isCustomProviderType(provider)) return false; // custom models come from config, not discovery
  await fetchAccountModels(env, row, apiKey, undefined, true);
  return true;
}

const CATALOG_FRESH_TTL_MS = 60 * 60 * 1000; // 1 hour fresh cache
const CATALOG_KV_TTL_SECONDS = 7 * 24 * 60 * 60; // Keep stale fallback in KV for 7 days
const ROUTING_METADATA_TTL_MS = 30_000;
const ROUTING_METADATA_CACHE_SIZE = 512;
const catalogKey = (provider: string, accountId: string) => `catalog:v3:${provider}:${accountId}`;
const routingMetadata = new WeakMap<KVNamespace, Map<string, { value: RouteTarget["metadata"]; at: number }>>();

type CatalogMetadata = Record<string, ModelMetadata>;

interface CachedCatalogEntry {
  ids: string[];
  meta?: CatalogMetadata;
  fetchedAt: number;
}

interface AccountCredentialRow extends Pick<RouteTarget, 'upstream_api_type' | 'strip_unsupported'> {
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  iv: string | null;
  ciphertext: string | null;
  custom_config: string | null;
  proxy_url: string | null;
}

function accountTarget(row: AccountCredentialRow, upstreamModel: string, metadata?: ModelMetadata): RouteTarget {
  const { account_id, provider, secret_ref, iv, ciphertext, custom_config, proxy_url } = row;
  return { account_id, provider, secret_ref, custom_config, upstream_model: upstreamModel, priority: 0, weight: 1,
    upstream_api_type: row.upstream_api_type, strip_unsupported: row.strip_unsupported,
    credential: iv && ciphertext ? { iv, ciphertext } : null, metadata, proxy: proxy_url };
}

export interface ListedModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

function toPricePerM(raw: unknown): number | undefined {
  if (typeof raw === 'string' && !raw.trim()) return;
  const num = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(num) || num < 0) return undefined;
  // OpenRouter pricing is USD per token (e.g. "0.00000015"); convert to USD per 1M tokens.
  return Math.round(num * 1_000_000 * 10000) / 10000;
}

function capability(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  return isRecord(value) && typeof value.supported === "boolean" ? value.supported : undefined;
}

export function parseProviderModelMeta(payload: unknown): { ids: string[]; meta: CatalogMetadata } {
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
  const meta: CatalogMetadata = Object.create(null);
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.unavailable === true) continue;
    if (typeof entry.id !== "string" || !entry.id.trim()) continue;
    const id = entry.id.trim();
    ids.push(id);

    const ctx = [entry.context_length, entry.context_window, entry.max_input_tokens]
      .find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    const pricing = entry.pricing && typeof entry.pricing === "object" ? (entry.pricing as Record<string, unknown>) : undefined;
    const promptPricePerM = pricing ? toPricePerM(pricing.prompt) : undefined;
    const completionPricePerM = pricing ? toPricePerM(pricing.completion) : undefined;
    const cacheReadPricePerM = toPricePerM(pricing?.input_cache_read);
    const cacheWritePricePerM = toPricePerM(pricing?.input_cache_write);
    const supportedParams = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
    const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
    const supportsTools = capability(entry.supports_tools) ?? capability(capabilities?.tools) ?? supportedParams?.includes("tools");
    const arch = isRecord(entry.architecture) ? entry.architecture : undefined;
    const inputMods = Array.isArray(arch?.input_modalities) ? arch.input_modalities : undefined;
    const supportsVision = capability(entry.supports_vision) ?? capability(capabilities?.image_input ?? capabilities?.vision) ?? inputMods?.includes("image");
    const reasoningParam = supportedParams?.some((param) => param === "reasoning" || param === "include_reasoning" || param === "reasoning_effort");
    const controls = [entry.reasoning, capabilities?.reasoning, capabilities?.thinking].filter(isRecord);
    const rawLevels = [entry.reasoning_efforts, entry.reasoning_levels, entry.reasoning_effort,
      ...controls.flatMap(control => [control.levels, control.effort, control.efforts])].find(Array.isArray);
    const levels = new Set(rawLevels?.filter((level): level is string => typeof level === 'string' &&
      /^[a-z][a-z0-9_-]{0,31}$/.test(level) && level !== 'default').slice(0, 16));
    if (controls.some(control => control.toggle === true)) levels.add('none');
    const supportsReasoning = capability(entry.supports_reasoning) ?? capability(capabilities?.reasoning) ?? capability(capabilities?.thinking)
      ?? capability(entry.reasoning) ?? (levels.size > 0 || reasoningParam || undefined);
    const reasoningEfforts = supportsReasoning !== false && (rawLevels || levels.size) ? [...levels].slice(0, 16) : undefined;
    const name = typeof entry.name === "string" && entry.name ? entry.name : undefined;
    const description = typeof entry.description === "string" && entry.description ? entry.description : undefined;
    const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
    const maxCompletion = [topProvider?.max_completion_tokens, entry.max_completion_tokens]
      .find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    const supportedParameters = supportedParams?.filter((param): param is string => typeof param === "string");

    if (
      ctx !== undefined ||
      promptPricePerM !== undefined ||
      completionPricePerM !== undefined ||
      supportsTools !== undefined ||
      supportsVision !== undefined ||
      supportsReasoning !== undefined || reasoningEfforts !== undefined ||
      name !== undefined ||
      description !== undefined ||
      maxCompletion !== undefined ||
      supportedParameters !== undefined
    ) {
      meta[id] = {
        ...(ctx !== undefined ? { contextLength: ctx } : {}),
        ...(promptPricePerM !== undefined ? { promptPricePerM } : {}),
        ...(completionPricePerM !== undefined ? { completionPricePerM } : {}),
        ...(cacheReadPricePerM !== undefined ? { cacheReadPricePerM } : {}),
        ...(cacheWritePricePerM !== undefined ? { cacheWritePricePerM } : {}),
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
        ...(reasoningEfforts ? { reasoningEfforts } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(maxCompletion !== undefined ? { maxCompletionTokens: maxCompletion } : {}),
        ...(supportedParameters !== undefined ? { supportedParameters } : {}),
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
  routingMetadata.delete(env.SEARCH_CACHE);
  await Promise.all([
    counted('kvDeletes',env.SEARCH_CACHE.delete(catalogKey(provider, accountId))).catch(() => {}),
    counted('kvDeletes',env.SEARCH_CACHE.delete(`catalog:v1:${provider}:${accountId}`)).catch(() => {}),
  ]);
}

/** Parse + enrich + keep/discard a freshly fetched upstream catalog, then
 * cache the surviving entries. Cache stores only kept offerings so stale
 * filter config never resurrects discarded models. */
async function filterAndCache(
  env: Env, provider: string, cacheKey: string, ids: string[], meta: CatalogMetadata,
  settings: CatalogFilterSettings,
): Promise<{ ids: string[]; meta: CatalogMetadata }> {
  const keptIds: string[] = [];
  const keptMeta: CatalogMetadata = Object.create(null);
  for (const id of ids) {
    const fullId = `${provider}/${id}`;
    const enriched = classifyOffering(fullId, provider, meta[id], settings, id);
    if (!enriched) continue;
    keptIds.push(id);
    keptMeta[id] = enriched;
  }
  // Always cache when upstream returned models — even if filtering kept none —
  // otherwise every request re-fetches the catalog until the KV entry expires.
  const entry: CachedCatalogEntry = { ids: keptIds, meta: keptMeta, fetchedAt: Date.now() };
  await counted('kvWrites',env.SEARCH_CACHE.put(cacheKey, JSON.stringify(entry), { expirationTtl: CATALOG_KV_TTL_SECONDS })).catch(() => {});
  routingMetadata.delete(env.SEARCH_CACHE);
  return { ids: keptIds, meta: keptMeta };
}

async function fetchAccountModels(
  env: Env,
  row: AccountCredentialRow,
  apiKey: string,
  routerHop?: RouterHop,
  forceRefresh = false,
): Promise<{ ids: string[]; meta: CatalogMetadata; stale: boolean }> {
  const adapter = adapters[row.provider];
  if (!adapter?.models) return { ids: [], meta: {}, stale: false };
  const cacheKey = catalogKey(row.provider, row.account_id);
  const cached = await counted('kvReads',env.SEARCH_CACHE.get<CachedCatalogEntry>(cacheKey, "json")).catch(() => null);
  if (!forceRefresh && cached && Array.isArray(cached.ids) && Date.now() - cached.fetchedAt < CATALOG_FRESH_TTL_MS) {
    return {
      ids: await filterSelectedModels(env.DB, row.account_id, cached.ids),
      meta: cached.meta ?? {},
      stale: false,
    };
  }

  const { url, headers, method = "GET", body: reqBody } = await adapter.models(apiKey, env);
  try {
    const res = await fetch(url, {
      method,
      headers: routedProviderHeaders({ url, headers }, adapter.isRouter, routerHop),
      ...(reqBody !== undefined ? { body: reqBody } : {}),
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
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
        body: redactUpstreamError(body, [apiKey]),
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
    const settings = defaultFilterSettings(env);
    const filtered = await filterAndCache(env, row.provider, cacheKey, ids, meta, settings);
    return { ids: await filterSelectedModels(env.DB, row.account_id, filtered.ids), meta: filtered.meta, stale: false };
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
  options: { forceRefresh?: boolean; routerHop?: RouterHop; scope?: string[] | null } = {},
): Promise<{
  models: ListedModel[];
  staleProviders: string[];
  modelMetadata: CatalogMetadata;
  accountMetadata: Map<string, CatalogMetadata>;
}> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.model_prefix, a.secret_ref, k.iv, k.ciphertext, a.custom_config, a.proxy_url
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow & { model_prefix: string | null }>();
  const accountMetadata = new Map<string, CatalogMetadata>();
  if (!results.length) return { models: [], staleProviders: [], modelMetadata: {}, accountMetadata };

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const staleSet = new Set<string>();
  const customs = results.flatMap(row => isCustomProviderType(row.provider) && row.iv && row.ciphertext
    ? [{ id: row.account_id, provider: row.provider, enabled: true, custom: readCustomProvider(row.custom_config) ?? undefined }] : []);
  const byAccount = new Map(customs.map(({ id, custom }) => [id, custom]));
  const names = namesByPrefix(customs);
  const modelMetadata: CatalogMetadata = {};
  const discovered = await Promise.all(results.map(async (row) => {
    if (isCustomProviderType(row.provider)) {
      const custom = byAccount.get(row.account_id);
      const models = custom?.models;
      if (!row.iv || !row.ciphertext || !models?.length) return [];
      const prefix = accountPrefix(row.provider, custom);
      const settings = defaultFilterSettings(env);
      const meta: CatalogMetadata = Object.create(null);
      for (const model of models) {
        const enriched = classifyOffering(`${row.provider}/${model.alias ?? model.id}`, row.provider, customModelMetadata(model), settings, model.id);
        if (enriched) meta[model.alias ?? model.id] = meta[model.id] = enriched;
      }
      accountMetadata.set(row.account_id, meta);
      return models.flatMap(({ id, alias }) => {
        const legacy = `${row.provider}/${alias ?? id}`;
        const prefixed = options.scope?.includes(legacy) ? legacy : `${prefix}/${names.get(prefix)!.get(alias ?? id)}`;
        if (!meta[alias ?? id]) return [];
        modelMetadata[prefixed] ??= meta[alias ?? id]!;
        return [{ provider: row.provider, id: prefixed }];
      });
    }
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return [];
    }
    if (!apiKey) return [];
    const { ids, meta, stale } = await fetchAccountModels(env, row, apiKey, options.routerHop, Boolean(options.forceRefresh));
    accountMetadata.set(row.account_id, meta);
    if (stale) staleSet.add(row.provider);
    return ids.map(id => {
      const legacy = `${row.provider}/${id}`;
      const published = row.model_prefix && !options.scope?.includes(legacy) ? `${row.model_prefix}/${id}` : legacy;
      if (Object.hasOwn(meta, id)) modelMetadata[published] = meta[id]!;
      return { provider: row.provider, id: published };
    });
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
  return { models, staleProviders: [...staleSet], modelMetadata, accountMetadata };
}

export async function findPrefixedTargets(db: D1Database, model: string): Promise<RouteTarget[] | null> {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  const prefix = model.slice(0, slash);
  const short = !Object.hasOwn(adapters, prefix) && !isCustomProviderType(prefix);
  if (short && !/^[a-z][a-z0-9_-]{0,31}$/.test(prefix)) return null;
  const upstreamModel = model.slice(slash + 1);

  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext, a.custom_config, a.proxy_url, a.upstream_api_type, a.strip_unsupported
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 AND ${short ? `(a.model_prefix = ?1 OR (a.custom_config IS NOT NULL AND
      COALESCE(json_extract(a.custom_config,'$.prefix'), CASE a.provider WHEN 'openai-compatible' THEN 'oa' WHEN 'anthropic-compatible' THEN 'cl' END) = ?1))`
      : "a.provider = ?"} ORDER BY a.created_at, a.id`).bind(prefix).all<AccountCredentialRow>();
  if (!results.length) return null;
  if (isCustomProviderType(results[0]!.provider)) {
    const entries = results.flatMap(row => row.iv && row.ciphertext ? [{ row, config: readCustomProvider(row.custom_config) }] : []);
    const names = short && customNames(entries.flatMap(({ config }) => config?.models ?? []));
    const targets = entries.flatMap(({ row, config }) => {
      const model = names ? config?.models.find(({ id, alias }) => names.get(alias ?? id) === upstreamModel)
        : findCustomModel(config, upstreamModel);
      return model ? [accountTarget(row, model.id, customModelMetadata(model))] : [];
    });
    return targets.length ? targets : null;
  }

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

  return gated.map((row) => accountTarget(row, upstreamModel));
}

/** Configured routes use the existing catalog cache; chat never probes a provider just for metadata. */
export async function attachCachedMetadata(env: Env, targets: RouteTarget[]): Promise<void> {
  let cache = routingMetadata.get(env.SEARCH_CACHE);
  if (!cache) routingMetadata.set(env.SEARCH_CACHE, cache = new Map());
  const at = Date.now();
  const uncached = targets.flatMap((target) => {
    if (target.metadata !== undefined || isCustomProviderType(target.provider)) return [];
    const key = catalogKey(target.provider, target.account_id);
    const modelKey = JSON.stringify([key, target.upstream_model]);
    const entry = cache.get(modelKey);
    if (entry && at >= entry.at && at - entry.at < ROUTING_METADATA_TTL_MS) {
      target.metadata = entry.value;
      return [];
    }
    return [{ target, key, modelKey }];
  });
  const keys = [...new Set(uncached.map(({ key }) => key))];
  const catalogs = new Map<string, CachedCatalogEntry | null>();
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const batch = await counted('kvReads',env.SEARCH_CACHE.get<CachedCatalogEntry>(chunk, "json"),chunk.length).catch(() => null);
    if (batch) for (const [key, value] of batch) catalogs.set(key, value);
  }
  for (const { target, key, modelKey } of uncached) {
    if (!catalogs.has(key)) continue; // A failed KV read should not populate the cache.
    const meta = catalogs.get(key)?.meta;
    const value = meta && Object.hasOwn(meta, target.upstream_model) ? meta[target.upstream_model] : undefined;
    target.metadata = value;
    const previous = cache.get(modelKey);
    if (previous && previous.at > at) continue;
    if (!previous && cache.size >= ROUTING_METADATA_CACHE_SIZE) cache.delete(cache.keys().next().value!);
    cache.set(modelKey, { value, at });
  }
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
export async function findAutoTargets(env: Env, model: string, routerHop?: RouterHop, effort?: string | null): Promise<RouteTarget[] | null> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext, a.custom_config, a.proxy_url, a.upstream_api_type, a.strip_unsupported
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow>();
  if (!results.length) return null;

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const targets: RouteTarget[] = [];
  await Promise.all(results.map(async (row) => {
    if (isCustomProviderType(row.provider)) {
      const config = readCustomProvider(row.custom_config);
      if (!row.iv || !row.ciphertext || !config?.models?.length) return;
      const matched = model === "auto" ? pickAutoModelForAccount(row.provider, config.models.filter(item =>
        acceptsEffort(customModelMetadata(item), effort) && !/^gpt-image-/i.test(item.id)).map(({ id }) => id)) : model;
      const entry = matched && (findCustomModel(config, matched)
        ?? config.models.find(({ id, alias }) => (alias ?? id).endsWith(`/${matched}`)));
      if (entry) targets.push(accountTarget(row, entry.id, customModelMetadata(entry)));
      return;
    }
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return;
    }
    if (!apiKey) return;
    const { ids, meta } = await fetchAccountModels(env, row, apiKey, routerHop);
    if (!ids.length) return;

    const matched = model === "auto"
      ? pickAutoModelForAccount(row.provider, ids.filter(id => (!meta[id]?.kind || meta[id]?.kind === 'chat') && acceptsEffort(meta[id], effort)))
      : ids.find((id) => id === model) ?? ids.find((id) => id.endsWith(`/${model}`));
    if (!matched) return;

    targets.push(accountTarget(row, matched, Object.hasOwn(meta, matched) ? meta[matched] : {}));
  }));

  return targets.length ? targets.slice(0, 8) : null;
}
