import { ROUTING_OBJECT } from "../account-cooldown";
import type { AdminConfig, Combo, ProviderAccount, UsageLogEntry, UsageSummary } from "./contracts";
import { publicCustomProvider, readCustomProvider } from "../providers/custom";
import type { RouterHop } from "../api/hop";
import { discoverPrefixedModelsWithMeta } from "../catalog";
import type { EncryptedCredential } from "../credentials";
import { FIRECRAWL_SETTING_KEY, listFirecrawlKeySummaries } from "../firecrawl";
import type { FirecrawlEnv } from "../firecrawl";
import { providerNames } from "../providers";
import { readProviderKeys } from "../storage";

type AccountRow = Pick<ProviderAccount, "id" | "label" | "provider"> & {
  enabled: number;
  secret_ref: string;
  encrypted: number;
  custom_config: string | null;
};

export const keyFields = `id, label, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt`;

export async function listAdminConfig(env: Env, options: { refreshModels?: boolean; routerHop?: RouterHop } = {}): Promise<AdminConfig> {
  const [accounts, combos, routes, keys, firecrawlKeys, summaryRow, logRows, discovered, metricRows] = await Promise.all([
    env.DB.prepare(`SELECT a.id, COALESCE(a.label, a.id) AS label, a.provider, a.enabled, a.secret_ref,
      a.custom_config, k.account_id IS NOT NULL AS encrypted FROM provider_accounts a
      LEFT JOIN provider_credentials k ON k.account_id = a.id ORDER BY label, a.id`).all<AccountRow>(),
    env.DB.prepare("SELECT id, enabled, strategy FROM models ORDER BY id").all<Pick<Combo, "id" | "strategy"> & { enabled: number }>(),
    env.DB.prepare(`SELECT model_id, account_id AS accountId, upstream_model AS upstreamModel, weight
      FROM model_routes ORDER BY model_id, priority, account_id, upstream_model`).all<Combo["routes"][number] & { model_id: string }>(),
    env.DB.prepare(`SELECT ${keyFields} FROM router_keys ORDER BY created_at DESC, id`).all<AdminConfig["keys"][number]>(),
    listFirecrawlKeySummaries(env as FirecrawlEnv),
    env.DB.prepare(`SELECT COUNT(*) AS totalRequests,
      SUM(CASE WHEN http_status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) AS successRequests,
      COALESCE(AVG(latency_ms), 0) AS avgLatencyMs,
      COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)), 0) AS totalTokens,
      COALESCE(SUM(COALESCE(cached_tokens, 0)), 0) AS cachedTokens,
      COALESCE(SUM(COALESCE(prompt_tokens, 0)), 0) AS promptTokens,
      COALESCE(SUM(COALESCE(cost_usd_micros, 0)), 0) AS totalCostUsdMicros,
      COALESCE(SUM(CASE WHEN COALESCE(cached_tokens, 0) > 0 THEN ROUND(
        cached_tokens
        * (CASE WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%claude%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%opus%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%sonnet%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%haiku%' THEN 0.90 ELSE 0.75 END)
        * (CASE WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%:free' THEN 0 WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%opus%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-5%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-4.5%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%o1%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%o3%' THEN 15 WHEN LOWER(COALESCE(upstream_model, requested_model)) LIKE '%sonnet%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%gpt-4o%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%pro%' OR LOWER(COALESCE(upstream_model, requested_model)) LIKE '%5.4%' THEN 3 ELSE 0.15 END)
      ) ELSE 0 END), 0) AS cacheSavingsUsdMicros
      FROM usage_logs`).first<{
      totalRequests: number; successRequests: number | null; avgLatencyMs: number;
      totalTokens: number; cachedTokens: number; promptTokens: number; totalCostUsdMicros: number; cacheSavingsUsdMicros: number;
    }>().catch(() => null),
    env.DB.prepare(`SELECT request_id AS requestId, account_id AS accountId, requested_model AS requestedModel, provider, upstream_model AS upstreamModel,
      http_status AS httpStatus, error_code AS errorCode, streamed, latency_ms AS latencyMs,
      prompt_tokens AS promptTokens, completion_tokens AS completionTokens, cached_tokens AS cachedTokens,
      cost_usd_micros AS costUsdMicros, created_at AS createdAt
      FROM usage_logs ORDER BY created_at DESC LIMIT 15`).all<Omit<UsageLogEntry, "streamed"> & { streamed: number }>()
      .catch(() => ({ results: [] })),
    discoverPrefixedModelsWithMeta(env, { forceRefresh: options.refreshModels, routerHop: options.routerHop }).catch(() => ({ models: [], staleProviders: [], modelMetadata: {} })),
    env.DB.prepare(`SELECT account_id AS accountId,
      ROUND(AVG(latency_ms)) AS avgLatencyMs,
      SUM(CASE WHEN http_status BETWEEN 200 AND 299 THEN 1 ELSE 0 END) * 1.0 / COUNT(*) AS successRate,
      COUNT(*) AS sampleCount
      FROM usage_logs WHERE account_id IS NOT NULL GROUP BY account_id`)
      .all<{ accountId: string; avgLatencyMs: number; successRate: number; sampleCount: number }>()
      .catch(() => ({ results: [] })),
  ]);
  const health = await (async () => {
    try {
      const rows = await env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT).describeAccounts(accounts.results.map(({ id }) => id));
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
  };
  const providerMetrics: AdminConfig["providerMetrics"] = {};
  for (const m of metricRows.results) {
    providerMetrics[m.accountId] = {
      avgLatencyMs: Math.round(m.avgLatencyMs ?? 0),
      successRate: m.successRate ?? 1,
      sampleCount: m.sampleCount ?? 0,
    };
  }
  return {
    accounts: accounts.results.map(({ id, label, provider, enabled, secret_ref, encrypted, custom_config }) => {
      const custom = readCustomProvider(custom_config);
      const state = health.get(id);
      return {
        id, label, provider, enabled: enabled === 1,
        credentialSource: encrypted ? "encrypted" : legacy.has(secret_ref) ? "worker-secret" : "missing",
        cooldownUntilMs: state?.open_until ?? null,
        cooldownStatus: state?.status ?? null,
        needsReauth: state?.needsReauth === 1,
        ...(custom ? { custom: publicCustomProvider(custom) } : {}),
      };
    }),
    providers: providerNames,
    combos: [...byModel.values()],
    keys: keys.results,
    firecrawlConfigured: firecrawlKeys.length > 0,
    firecrawlKeys,
    usageSummary,
    recentLogs: logRows.results.map((row) => ({ ...row, streamed: row.streamed === 1 })),
    discoveredModels: discovered.models.map((item) => item.id),
    staleProviders: discovered.staleProviders,
    modelMetadata: discovered.modelMetadata,
    providerMetrics,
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
