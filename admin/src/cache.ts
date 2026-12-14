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
      accounts: parsed.accounts.map((account) => ({ ...account, needsReauth: account.needsReauth === true, hasProxy: account.hasProxy === true })),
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
      accounts: config.accounts.map(({ id, prefix, label, provider, enabled, credentialSource, cooldownUntilMs, cooldownStatus, needsReauth, hasProxy }) => ({
        id,
        prefix,
        label,
        provider,
        enabled,
        credentialSource,
        cooldownUntilMs,
        cooldownStatus,
        needsReauth,
        hasProxy,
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

export function hydrateConfigFromCache(cached: CachedAdminData): AdminConfig | null {
  // Stats and recent logs are intentionally NOT hydrated from cache: the local
  // cache only stores safe account/combo display fields (see writeAdminCache).
  // Hydrating them as zeros made the dashboard render "0 requests" and an empty
  // log before the first server fetch completed. Return null so the UI shows a
  // skeleton until real server data arrives instead of zero-filled placeholders.
  void cached;
  return null;
}
