import { counted } from '../operations';
import { ROUTING_OBJECT, breakerPolicy } from "../account-cooldown";
import type { AdminConfig, Combo, ProviderAccount, RouterKey, TopologyData, UsageSummary } from "./contracts";
import { logQuery, readLog, type LogRow } from "./traffic";
import { publicCustomProvider, readCustomProvider } from "../providers/custom";
import type { RouterHop } from "../api/hop";
import { discoverPrefixedModelsWithMeta } from "../catalog";
import type { EncryptedCredential } from "../credentials";
import { FIRECRAWL_SETTING_KEY, listFirecrawlKeySummaries } from "../firecrawl";
import type { FirecrawlEnv } from "../firecrawl";
import { providerNames } from "../providers";
import { parseAllowedModels, readProviderKeys } from "../storage";
import { readTokenSaverSettings } from "../token-saver";

type AccountRow = Pick<ProviderAccount, "id" | "label" | "provider"> & {
  enabled: number;
  secret_ref: string;
  encrypted: number;
  custom_config: string | null;
  model_prefix: string | null;
  proxy_url: string | null;
};

export const keyFields = `id, label, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt, allowed_models AS allowedModelsText`;

export interface RouterKeyRow {
  id: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  allowedModelsText: string | null;
}

export function toRouterKey(row: RouterKeyRow): RouterKey {
  const { allowedModelsText, ...rest } = row;
  return { ...rest, allowedModels: parseAllowedModels(allowedModelsText) };
}

// Cache only resolved aggregates. D1 promises cannot be shared across Worker requests.
const aggregateCache = new WeakMap<D1Database, Map<string, { until: number; value: unknown }>>();
async function aggregate<T>(db: D1Database, name: string, load: () => Promise<T>): Promise<T> {
  let entries = aggregateCache.get(db);
  if (!entries) aggregateCache.set(db, entries = new Map());
  const hit = entries.get(name);
  if (hit && hit.until > Date.now()) return hit.value as T;
  const value = await load();
  entries.set(name, { until: Date.now() + 15_000, value });
  return value;
}

export async function listAdminConfig(env: Env, options: { refreshModels?: boolean; routerHop?: RouterHop } = {}): Promise<AdminConfig> {
  const [accounts, combos, routes, keys, firecrawlKeys, summaryRow, logRows, topologyRows, discovered, metricRows, tokenSaver, savings] = await Promise.all([
    env.DB.prepare(`SELECT a.id, COALESCE(a.label, a.id) AS label, a.provider, a.enabled, a.secret_ref,
      a.custom_config, a.model_prefix, a.proxy_url, k.account_id IS NOT NULL AS encrypted FROM provider_accounts a
      LEFT JOIN provider_credentials k ON k.account_id = a.id ORDER BY label, a.id`).all<AccountRow>(),
    env.DB.prepare("SELECT id, enabled, strategy FROM models ORDER BY id").all<Pick<Combo, "id" | "strategy"> & { enabled: number }>(),
    env.DB.prepare(`SELECT model_id, account_id AS accountId, upstream_model AS upstreamModel, weight
      FROM model_routes ORDER BY model_id, priority, account_id, upstream_model`).all<Combo["routes"][number] & { model_id: string }>(),
    env.DB.prepare(`SELECT ${keyFields} FROM router_keys ORDER BY created_at DESC, rowid DESC`).all<RouterKeyRow>(),
    listFirecrawlKeySummaries(env as FirecrawlEnv),
    aggregate(env.DB, "usage", () => env.DB.prepare(`SELECT COUNT(*) AS totalRequests,
      SUM(CASE WHEN http_status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) AS successRequests,
      COALESCE(AVG(latency_ms), 0) AS avgLatencyMs,
      COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) AS totalTokens,
      COALESCE(SUM(COALESCE(cached_tokens, 0)), 0) AS cachedTokens,
      COALESCE(SUM(COALESCE(prompt_tokens, 0)), 0) AS promptTokens,
      COALESCE(SUM(COALESCE(cost_usd_micros, 0)), 0) AS totalCostUsdMicros,
      COUNT(cost_usd_micros) AS pricedRequests,
      COALESCE(SUM(CASE WHEN COALESCE(cached_tokens, 0) > 0 THEN ROUND(
        cached_tokens
        * (CASE WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%claude%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%opus%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%sonnet%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%haiku%' THEN 0.90 ELSE 0.75 END)
        * (CASE WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%:free' THEN 0 WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%opus%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-5%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-4.5%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%o1%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%o3%' THEN 15 WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%sonnet%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-4o%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%pro%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%5.4%' THEN 3 ELSE 0.15 END)
      ) ELSE 0 END), 0) AS cacheSavingsUsdMicros
      FROM (SELECT http_status, latency_ms, prompt_tokens, completion_tokens, cached_tokens,
        cost_usd_micros, upstream_model, requested_model FROM usage_logs ORDER BY created_at DESC LIMIT 10000)`).first<Omit<UsageSummary, "successRequests" | "savedTokensTotal" | "savedTokensToday"> & { successRequests: number | null }>()),
    env.DB.prepare(`${logQuery} ORDER BY created_at DESC, rowid DESC LIMIT 15`).all<LogRow>(),
    aggregate(env.DB, "topology", () => env.DB.prepare(`SELECT router_key_id AS keyId,
        COALESCE((SELECT label FROM router_keys WHERE router_keys.id = usage_logs.router_key_id), 'tanpa nama') AS keyName,
        requested_model AS requestedModel, provider,
        COUNT(*) AS requestCount,
        SUM(CASE WHEN http_status < 400 THEN 1 ELSE 0 END) AS successCount
      FROM (SELECT router_key_id, requested_model, provider, http_status FROM usage_logs
        WHERE created_at >= unixepoch() - 60 ORDER BY created_at DESC LIMIT 1000) AS usage_logs
      WHERE router_key_id IS NOT NULL
      GROUP BY router_key_id, requested_model, provider
      ORDER BY requestCount DESC`)
      .all<{ keyId: string; keyName: string; requestedModel: string; provider: string | null; requestCount: number; successCount: number }>()),
    discoverPrefixedModelsWithMeta(env, { forceRefresh: options.refreshModels, routerHop: options.routerHop }).catch(() => ({ models: [], staleProviders: [], modelMetadata: {} })),
    aggregate(env.DB, "metrics", () => env.DB.prepare(`SELECT account_id AS accountId,
      ROUND(AVG(latency_ms)) AS avgLatencyMs,
      SUM(CASE WHEN http_status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) * 1.0 / COUNT(*) AS successRate,
      COUNT(*) AS sampleCount
      FROM (SELECT account_id, latency_ms, http_status FROM usage_logs
        WHERE http_status != 499 AND (attempts IS NULL OR json_array_length(attempts)>0) AND error_code IS NOT 'no_provider'
        ORDER BY created_at DESC LIMIT 1000) WHERE account_id IS NOT NULL GROUP BY account_id`)
      .all<{ accountId: string; avgLatencyMs: number; successRate: number; sampleCount: number }>()),
    readTokenSaverSettings(env.DB, true),
    env.DB.prepare(`SELECT (SELECT tokens FROM token_savings WHERE bucket = -1) AS total,
      (SELECT tokens FROM token_savings WHERE bucket = unixepoch() / 86400) AS today`).first<{ total: number; today: number | null }>(),
  ]);
  const health = await (async () => {
    try {
      const rows = await counted('routingRpc',env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT).describeAccounts(accounts.results.map(({ id }) => id)));
      return new Map(rows.map((row) => [row.account_id, row]));
    } catch {
      return new Map<string, never>();
    }
  })();
  let legacy: ReadonlyMap<string, string> = new Map();
  try {
    legacy = readProviderKeys(env.PROVIDER_API_KEYS);
  } catch {
    // The console can configure encrypted credentials even if the optional legacy map is invalid.
  }
  const byModel = new Map<string, Combo>(combos.results.map(({ id, enabled, strategy }) => [id, { id, enabled: enabled === 1, strategy, routes: [] }]));
  for (const { model_id, accountId, upstreamModel, weight } of routes.results) byModel.get(model_id)?.routes.push({ accountId, upstreamModel, weight });
  const usageSummary: UsageSummary = {
    totalRequests: summaryRow?.totalRequests ?? 0,
    successRequests: summaryRow?.successRequests ?? 0,
    avgLatencyMs: Math.round(summaryRow?.avgLatencyMs ?? 0),
    totalTokens: summaryRow?.totalTokens ?? 0,
    cachedTokens: summaryRow?.cachedTokens ?? 0,
    promptTokens: summaryRow?.promptTokens ?? 0,
    totalCostUsdMicros: summaryRow?.totalCostUsdMicros ?? 0,
    cacheSavingsUsdMicros: summaryRow?.cacheSavingsUsdMicros ?? 0,
    pricedRequests: summaryRow?.pricedRequests ?? 0,
    savedTokensToday: savings?.today ?? 0,
    savedTokensTotal: savings?.total ?? 0,
  };
  const providerMetrics: AdminConfig["providerMetrics"] = {};
  for (const m of metricRows.results) {
    providerMetrics[m.accountId] = {
      avgLatencyMs: Math.round(m.avgLatencyMs ?? 0),
      successRate: m.successRate ?? 1,
      sampleCount: m.sampleCount ?? 0,
    };
  }
  const tokenMap = new Map<string, TopologyData["tokens"][number]>();
  const providerRequestCounts = new Map<string, number>();
  let topologyTotal = 0;
  let topologySuccess = 0;
  for (const row of topologyRows.results) {
    const count = Number(row.requestCount) || 0;
    const success = Number(row.successCount) || 0;
    topologyTotal += count;
    topologySuccess += success;
    let token = tokenMap.get(row.keyId);
    if (!token) {
      token = {
        keyId: row.keyId,
        keyName: row.keyName || "tanpa nama",
        totalRequests: 0,
        successRate: 0,
        comboCounts: {},
        providerCounts: {},
      };
      tokenMap.set(row.keyId, token);
    }
    token.totalRequests += count;
    token.successRate += success;
    token.comboCounts[row.requestedModel] = (token.comboCounts[row.requestedModel] ?? 0) + count;
    if (row.provider) {
      token.providerCounts[row.provider] = (token.providerCounts[row.provider] ?? 0) + count;
      providerRequestCounts.set(row.provider, (providerRequestCounts.get(row.provider) ?? 0) + count);
    }
  }
  // Convert accumulated successes into rates after the single pass over grouped rows.
  for (const token of tokenMap.values()) {
    token.successRate = Math.round((token.successRate / token.totalRequests) * 100);
  }
  const topologyProviders: TopologyData["providers"] = [];
  const seenProviders = new Set<string>();
  const cooldownByProvider = new Map<string, number>();
  for (const account of accounts.results) {
    const state = health.get(account.id);
    if (state?.open_until && state.open_until > Date.now()) {
      cooldownByProvider.set(account.provider, Math.max(cooldownByProvider.get(account.provider) ?? 0, state.open_until));
    }
  }
  for (const account of accounts.results) {
    const provider = account.provider;
    if (seenProviders.has(provider)) continue;
    seenProviders.add(provider);
    topologyProviders.push({
      provider,
      label: account.label || provider,
      requestCount: providerRequestCounts.get(provider) ?? 0,
      cooldownUntilMs: cooldownByProvider.get(provider) ?? null,
    });
  }
  for (const [provider, requestCount] of providerRequestCounts) {
    if (seenProviders.has(provider)) continue;
    seenProviders.add(provider);
    topologyProviders.push({ provider, label: provider, requestCount, cooldownUntilMs: null });
  }
  topologyProviders.sort((a, b) => b.requestCount - a.requestCount);
  const topology: TopologyData = {
    tokens: [...tokenMap.values()].sort((a, b) => b.totalRequests - a.totalRequests),
    providers: topologyProviders,
    totalRequests: topologyTotal,
    successRate: topologyTotal ? Math.round((topologySuccess / topologyTotal) * 100) : 100,
    combos: [...byModel.keys()],
  };
  return {
    breaker: breakerPolicy(env),
    accounts: accounts.results.map(({ id, label, provider, enabled, secret_ref, encrypted, custom_config, model_prefix, proxy_url }) => {
      const custom = readCustomProvider(custom_config);
      const state = health.get(id);
      return {
        id, label, provider, enabled: enabled === 1,
        prefix: model_prefix ?? custom?.prefix,
        hasProxy: proxy_url !== null,
        credentialSource: encrypted ? "encrypted" : legacy.has(secret_ref) ? "worker-secret" : "missing",
        ...(state?.open_until === 0 ? { degraded:true } : {}),
        cooldownUntilMs: state?.open_until || null,
        cooldownStatus: state?.status ?? null,
        needsReauth: state?.needsReauth === 1,
        ...(custom ? { custom: publicCustomProvider(custom) } : {}),
      };
    }),
    providers: providerNames,
    combos: [...byModel.values()],
    keys: keys.results.map(toRouterKey),
    firecrawlConfigured: firecrawlKeys.length > 0,
    firecrawlKeys,
    tokenSaver,
    usageSummary,
    recentLogs: logRows.results.map(readLog),
    discoveredModels: discovered.models.map((item) => item.id),
    staleProviders: discovered.staleProviders,
    modelMetadata: discovered.modelMetadata,
    providerMetrics,
    topology,
  };
}

export function replaceGatewaySetting(db: D1Database, key: string, { iv, ciphertext }: EncryptedCredential) {
  return db.prepare(`INSERT INTO gateway_settings (key, iv, ciphertext, updated_at)
    VALUES (?, ?, ?, unixepoch())
    ON CONFLICT(key) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = unixepoch()`).bind(key, iv, ciphertext);
}

export const GATEWAY_FIRECRAWL_KEY = FIRECRAWL_SETTING_KEY;

export function replaceCredential(db: D1Database, id: string, { iv, ciphertext }: EncryptedCredential) {
  return db.prepare(`INSERT INTO provider_credentials (account_id, iv, ciphertext)
    SELECT id, ?, ? FROM provider_accounts WHERE id = ?
    ON CONFLICT(account_id) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext`).bind(iv, ciphertext, id);
}

export async function writeCombo(db: D1Database, id: string, combo: Omit<Combo, "id" | "strategy"> & Partial<Pick<Combo, "strategy">>, update: boolean): Promise<boolean> {
  const statements = update ? [
    db.prepare("UPDATE models SET enabled = ?, strategy = COALESCE(?, strategy) WHERE id = ?").bind(Number(combo.enabled), combo.strategy ?? null, id),
    db.prepare("DELETE FROM model_routes WHERE model_id = ?").bind(id),
  ] : [db.prepare("INSERT INTO models (id, enabled, strategy) VALUES (?, ?, ?)").bind(id, Number(combo.enabled), combo.strategy ?? "priority")];
  for (const [index, target] of combo.routes.entries()) {
    statements.push(db.prepare(`INSERT INTO model_routes (model_id, priority, account_id, upstream_model, weight)
      SELECT id, ?, ?, ?, ? FROM models WHERE id = ?`).bind(index + 1, target.accountId, target.upstreamModel, target.weight ?? 1, id));
  }
  // D1 batches are transactional; a failed insert must not erase the existing route order.
  const [saved] = await db.batch(statements);
  return !!saved?.meta.changes;
}
