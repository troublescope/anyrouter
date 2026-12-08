import type { AdminConfig, Combo, ProviderAccount } from "../../src/admin/contracts";

const CACHE_KEY = "anyrouter:data:v1";

export interface CachedAdminData {
  savedAt: number;
  accounts: ProviderAccount[];
  providers: string[];
  combos: Combo[];
  discoveredModels: string[];
  staleProviders?: string[];
}

export function readAdminCache(): CachedAdminData | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedAdminData>;
    if (
      typeof parsed.savedAt !== "number" ||
      !Array.isArray(parsed.accounts) ||
      !Array.isArray(parsed.providers) ||
      !Array.isArray(parsed.combos) ||
      !Array.isArray(parsed.discoveredModels)
    ) {
      return null;
    }
    return {
      savedAt: parsed.savedAt,
      accounts: parsed.accounts.map((account) => ({ ...account, needsReauth: account.needsReauth === true })),
      providers: parsed.providers,
      combos: parsed.combos.map((combo) => ({ ...combo, strategy: combo.strategy ?? "priority" })),
      discoveredModels: parsed.discoveredModels,
      ...(Array.isArray(parsed.staleProviders) ? { staleProviders: parsed.staleProviders } : {}),
    };
  } catch {
    return null;
  }
}

export function writeAdminCache(config: AdminConfig): void {
  try {
    // Store only safe display fields; never store API keys, OAuth tokens, or router keys.
    const payload: CachedAdminData = {
      savedAt: Date.now(),
      accounts: config.accounts.map(({ id, label, provider, enabled, credentialSource, cooldownUntilMs, cooldownStatus, needsReauth }) => ({
        id,
        label,
        provider,
        enabled,
        credentialSource,
        cooldownUntilMs,
        cooldownStatus,
        needsReauth,
      })),
      providers: [...config.providers],
      combos: config.combos.map((c) => ({
        id: c.id,
        enabled: c.enabled,
        strategy: c.strategy,
        routes: c.routes.map((r) => ({ accountId: r.accountId, upstreamModel: r.upstreamModel, weight: r.weight })),
      })),
      discoveredModels: [...config.discoveredModels],
      ...(config.staleProviders?.length ? { staleProviders: [...config.staleProviders] } : {}),
    };
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearAdminCache(): void {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function hydrateConfigFromCache(cached: CachedAdminData): AdminConfig {
  return {
    accounts: cached.accounts,
    providers: cached.providers,
    combos: cached.combos,
    keys: [],
    firecrawlConfigured: false,
    usageSummary: {
      totalRequests: 0,
      successRequests: 0,
      avgLatencyMs: 0,
      totalTokens: 0,
      cachedTokens: 0,
      promptTokens: 0,
      totalCostUsdMicros: 0,
      cacheSavingsUsdMicros: 0,
    },
    recentLogs: [],
    discoveredModels: cached.discoveredModels,
    ...(cached.staleProviders ? { staleProviders: cached.staleProviders } : {}),
  };
}
