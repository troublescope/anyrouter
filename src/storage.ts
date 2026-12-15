import { type ComboStrategy, type ModelMetadata } from "./admin/contracts";
import type { RouterHop } from "./api/hop";
import { discoverPrefixedModelsWithMeta, type ListedModel } from "./catalog";
import { CredentialCache, hashRouterKey, invalidateImportedKeys } from "./credentials";
import type { EncryptedCredential } from "./credentials";
import { customModelMetadata, findCustomModel, readCustomProvider } from "./providers/custom";
import type { ProviderName } from "./providers/types";

export interface RouteTarget {
  upstream_api_type?: import('./admin/contracts').CustomProviderSettings['upstreamApiType'] | null;
  strip_unsupported?: number;
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  upstream_model: string;
  priority: number;
  weight: number;
  metadata?: ModelMetadata;
  custom_config: string | null;
  credential: EncryptedCredential | null;
  /** Raw encrypted per-account proxy envelope JSON (migration 0018), when set from the dashboard. */
  proxy?: string | null;
}

type RouteRow = { [Key in keyof Omit<RouteTarget, "credential" | "metadata" | "proxy">]: RouteTarget[Key] | null } & {
  strategy: ComboStrategy;
  iv: string | null;
  ciphertext: string | null;
  proxy_url: string | null;
};

const keyEncoder = new TextEncoder();

export interface RouterKeyIdentity {
  id: string;
  label: string;
  budget: 'warn' | 'block' | null;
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
  // CASE short-circuits: unlimited keys never scan usage history.
  const row = await db.prepare(`SELECT id, label, allowed_models,
    CASE WHEN daily_usd IS NOT NULL OR monthly_usd IS NOT NULL THEN (
      SELECT CASE WHEN sum(cost_usd) FILTER (WHERE created_at>=unixepoch('now','start of day')) >= k.daily_usd
        OR sum(cost_usd)>=k.monthly_usd THEN k.budget_action END
      FROM usage_logs WHERE router_key_id=k.id AND created_at>=CASE WHEN k.monthly_usd IS NULL
        THEN unixepoch('now','start of day') ELSE unixepoch('now','start of month') END
    ) END AS budget FROM router_keys k
    WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > unixepoch())`)
    .bind(hash).first<{ id: string; label: string; allowed_models: string | null; budget: RouterKeyIdentity['budget'] }>();
  if (!row) return null;
  return { id: row.id, label: row.label, budget: row.budget, allowedModels: parseAllowedModels(row.allowed_models) };
}

/** One `/v1/models` entry: OpenAI-required fields plus the OpenRouter-style
 * enrichment (name, pricing, architecture, supported_parameters,
 * top_provider) that aggregator-shaped clients read. Fields are only
 * emitted when catalog metadata actually knows them — never fabricated —
 * except `name`, which falls back to the client-visible id. */
export interface ModelListEntry extends ListedModel {
  name: string;
  description?: string;
  context_length?: number;
  architecture?: { modality: string; input_modalities: string[]; output_modalities: string[] };
  pricing?: {
    prompt: string; completion: string; request: string; image: string;
    web_search: string; input_cache_read: string; input_cache_write: string;
  };
  top_provider?: { context_length?: number; max_completion_tokens?: number; is_moderated: boolean };
  supported_parameters?: string[];
  reasoning?: { levels: string[]; inferred?: boolean };
  capabilities?: Partial<Record<"tools" | "vision" | "reasoning" | "image_gen", boolean>>;
  /** "free" | "paid" classification; omitted when unknown. */
  tier?: "free" | "paid";
  /** chat | image | embedding; omitted when unknown. */
  kind?: "chat" | "image" | "embedding";
}

function perTokenPrice(perM: number): string {
  if (perM === 0) return "0";
  const trimmed = (perM / 1_000_000).toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
  return trimmed || "0";
}

export function toModelOutput(base: ListedModel, meta?: ModelMetadata): ModelListEntry {
  const out: ModelListEntry = { ...base, name: meta?.name ?? base.id };
  if (meta?.description) out.description = meta.description;
  if (meta?.contextLength !== undefined) out.context_length = meta.contextLength;
  const capabilities: NonNullable<ModelListEntry["capabilities"]> = {};
  if (meta?.supportsTools !== undefined) capabilities.tools = meta.supportsTools;
  if (meta?.supportsVision !== undefined) capabilities.vision = meta.supportsVision;
  if (meta?.supportsReasoning !== undefined) capabilities.reasoning = meta.supportsReasoning;
  if (Object.keys(capabilities).length) out.capabilities = capabilities;
  if (meta?.tier) out.tier = meta.tier;
  if (meta?.kind) out.kind = meta.kind;
  if (meta?.supportsImageGen) (out.capabilities ??= {}).image_gen = true;
  if (meta?.supportsTools !== undefined || meta?.supportsVision !== undefined) {
    const input = ["text", ...(meta.supportsVision ? ["image"] : [])];
    out.architecture = { modality: `${input.join("+")}->text`, input_modalities: input, output_modalities: ["text"] };
  }
  if (meta?.promptPricePerM !== undefined || meta?.completionPricePerM !== undefined) {
    out.pricing = {
      prompt: meta.promptPricePerM !== undefined ? perTokenPrice(meta.promptPricePerM) : "0",
      completion: meta.completionPricePerM !== undefined ? perTokenPrice(meta.completionPricePerM) : "0",
      request: "0", image: "0", web_search: "0", input_cache_read: "0", input_cache_write: "0",
    };
  }
  if (meta?.contextLength !== undefined || meta?.maxCompletionTokens !== undefined) {
    out.top_provider = {
      ...(meta.contextLength !== undefined ? { context_length: meta.contextLength } : {}),
      ...(meta.maxCompletionTokens !== undefined ? { max_completion_tokens: meta.maxCompletionTokens } : {}),
      is_moderated: false,
    };
  }
  if (meta?.supportedParameters?.length) {
    out.supported_parameters = meta.supportedParameters;
  } else if (meta && (meta.supportsTools !== undefined || meta.supportsReasoning !== undefined || meta.contextLength !== undefined)) {
    out.supported_parameters = [
      "temperature", "top_p", "max_tokens", "stop",
      ...(meta.supportsTools ? ["tools", "tool_choice"] : []),
      ...(meta.supportsReasoning ? ["reasoning"] : []),
    ];
  }
  if (meta?.supportsReasoning !== false && meta?.reasoningEfforts) {
    out.reasoning = { levels: meta.reasoningEfforts, ...(meta.reasoningInferred ? { inferred: true } : {}) };
    if (meta.reasoningEfforts.length) out.supported_parameters = [...new Set([...(out.supported_parameters ?? []), 'reasoning_effort'])];
  }
  return out;
}

export async function listModels(env: Env, routerHop?: RouterHop, scope?: string[] | null) {
  const [{ results }, { models: discovered, accountMetadata, modelMetadata }] = await Promise.all([
    env.DB.prepare(`SELECT m.id, m.created_at AS created, a.id AS account_id, r.upstream_model
      FROM models m JOIN model_routes r ON r.model_id = m.id JOIN provider_accounts a ON a.id = r.account_id
      WHERE m.enabled = 1 AND a.enabled = 1 ORDER BY m.id`)
      .all<{ id: string; created: number; account_id: string; upstream_model: string }>(),
    discoverPrefixedModelsWithMeta(env, { routerHop, scope }),
  ]);
  // Merge per-target catalog metadata into one combo view: context and
  // price floors (routing may land on any target), capability AND over the
  // targets that know it, supported_parameters intersected only while
  // every known-metadata target publishes a list.
  const mergedById = new Map<string, ModelMetadata>();
  const incompleteParams = new Set<string>();
  const mergeInto = (id: string, meta?: ModelMetadata) => {
    if (!meta) return;
    let acc = mergedById.get(id);
    if (!acc) mergedById.set(id, acc = {});
    acc.name ??= meta.name;
    acc.description ??= meta.description;
    const min = (cur: number | undefined, next: number | undefined) =>
      cur === undefined ? next : next === undefined ? cur : Math.min(cur, next);
    acc.contextLength = min(acc.contextLength, meta.contextLength);
    acc.maxCompletionTokens = min(acc.maxCompletionTokens, meta.maxCompletionTokens);
    acc.promptPricePerM = min(acc.promptPricePerM, meta.promptPricePerM);
    acc.completionPricePerM = min(acc.completionPricePerM, meta.completionPricePerM);
    const and = (cur: boolean | undefined, next: boolean | undefined) =>
      cur === undefined ? next : next === undefined ? cur : cur && next;
    acc.supportsTools = and(acc.supportsTools, meta.supportsTools);
    acc.supportsVision = and(acc.supportsVision, meta.supportsVision);
    acc.supportsReasoning = and(acc.supportsReasoning, meta.supportsReasoning);
    if (meta.reasoningEfforts) {
      acc.reasoningEfforts = acc.reasoningEfforts === undefined ? [...meta.reasoningEfforts]
        : acc.reasoningEfforts.filter(level => meta.reasoningEfforts!.includes(level));
      if (meta.reasoningInferred) acc.reasoningInferred = true;
    }
    if (!incompleteParams.has(id) && meta.supportedParameters?.length) {
      acc.supportedParameters = acc.supportedParameters === undefined
        ? [...meta.supportedParameters]
        : acc.supportedParameters.filter((p) => meta.supportedParameters!.includes(p));
    } else {
      // A target with metadata but no published list voids the raw list;
      // toModelOutput then synthesizes parameters from merged capabilities.
      acc.supportedParameters = undefined;
      incompleteParams.add(id);
    }
  };
  const byId = new Map<string, ListedModel>();
  for (const { id, created, account_id, upstream_model } of results) {
    if (!byId.has(id)) byId.set(id, { id, created, object: "model", owned_by: "anyrouter" });
    const catalog = accountMetadata.get(account_id);
    if (catalog && Object.hasOwn(catalog, upstream_model)) mergeInto(id, catalog[upstream_model]);
  }
  const combos = [...byId.values()].map((m) => toModelOutput(m, mergedById.get(m.id)));
  const comboIds = new Set(byId.keys());
  const autoLevels = [...new Set(discovered.flatMap(({ id }) => modelMetadata[id]?.reasoningEfforts ?? []))];
  const autoEntry = !comboIds.has("auto") && discovered.length
    ? [toModelOutput({ id: "auto", object: "model", created: Math.floor(Date.now() / 1000), owned_by: "anyrouter" },
      autoLevels.length ? { supportsReasoning: true, reasoningEfforts: autoLevels, reasoningInferred: true } : undefined)]
    : [];
  if (autoEntry.length) comboIds.add("auto");
  return [
    ...combos,
    ...autoEntry,
    ...discovered.filter((model) => !comboIds.has(model.id)).map((model) => toModelOutput(model, modelMetadata[model.id])),
  ];
}

export async function findTargets(db: D1Database, model: string): Promise<{ strategy: ComboStrategy; targets: RouteTarget[] } | null> {
  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, r.upstream_model,
    r.priority, r.weight, m.strategy, k.iv, k.ciphertext, a.custom_config, a.proxy_url, a.upstream_api_type, a.strip_unsupported
    FROM models m
    LEFT JOIN model_routes r ON r.model_id = m.id
    LEFT JOIN provider_accounts a ON a.id = r.account_id AND a.enabled = 1
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE m.id = ? AND m.enabled = 1 ORDER BY a.id IS NULL, r.priority, a.id, r.upstream_model LIMIT 8`).bind(model).all<RouteRow>();
  if (!results.length) return null;
  const seen = new Set<string>();
  const targets: RouteTarget[] = results.flatMap(({ account_id, provider, secret_ref, upstream_model, priority, weight, iv, ciphertext, custom_config, proxy_url, upstream_api_type, strip_unsupported }) => {
    if (!account_id || !provider || !secret_ref || !upstream_model || priority === null || weight === null) return [];
    const model = custom_config && findCustomModel(readCustomProvider(custom_config), upstream_model);
    const resolvedModel = model ? model.id : upstream_model;
    const key = JSON.stringify([account_id, resolvedModel]);
    if (seen.has(key)) return []; // A combo could contain both a model ID and its custom alias.
    seen.add(key);
    return [{
      account_id, provider, secret_ref, upstream_model: resolvedModel, priority, weight, custom_config, upstream_api_type, strip_unsupported: strip_unsupported ?? 0,
      metadata: model ? customModelMetadata(model) : undefined,
      credential: iv && ciphertext ? { iv, ciphertext } : null,
      proxy: proxy_url,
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
