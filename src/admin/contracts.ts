import type { ProviderName } from "../providers/types";

export interface ProviderAccount {
  id: string;
  label: string;
  provider: ProviderName;
  enabled: boolean;
  credentialSource: "encrypted" | "worker-secret" | "missing";
  cooldownUntilMs: number | null;
  cooldownStatus: number | null;
}

export interface ComboTarget {
  accountId: string;
  upstreamModel: string;
}

export interface Combo {
  id: string;
  enabled: boolean;
  routes: ComboTarget[];
}

export interface RouterKey {
  id: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface UsageSummary {
  totalRequests: number;
  successRequests: number;
  avgLatencyMs: number;
  totalTokens: number;
  cachedTokens: number;
  promptTokens: number;
  totalCostUsdMicros: number;
}

export interface UsageLogEntry {
  requestId: string;
  requestedModel: string;
  provider: string | null;
  upstreamModel: string | null;
  httpStatus: number;
  errorCode: string | null;
  streamed: boolean;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  costUsdMicros: number | null;
  createdAt: number;
}

export interface AdminConfig {
  accounts: ProviderAccount[];
  providers: string[];
  combos: Combo[];
  keys: RouterKey[];
  firecrawlConfigured: boolean;
  usageSummary: UsageSummary;
  recentLogs: UsageLogEntry[];
  discoveredModels: string[];
}

export interface CreatedRouterKey {
  key: RouterKey;
  secret: string;
}
