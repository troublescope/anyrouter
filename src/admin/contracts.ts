import type { ProviderName } from "../providers/types";

export const COMBO_STRATEGIES = ["priority", "round_robin", "weighted", "fastest", "cheapest"] as const;
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number];

export interface ProviderAccount {
  id: string;
  label: string;
  provider: ProviderName;
  enabled: boolean;
  credentialSource: "encrypted" | "worker-secret" | "missing";
  cooldownUntilMs: number | null;
  cooldownStatus: number | null;
  needsReauth: boolean;
}

export interface ComboTarget {
  accountId: string;
  upstreamModel: string;
  weight?: number;
}

export interface Combo {
  id: string;
  enabled: boolean;
  strategy: ComboStrategy;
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
  cacheSavingsUsdMicros: number;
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

export interface ModelMetadata {
  contextLength?: number;
  promptPricePerM?: number;
  completionPricePerM?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
}

export interface ProviderMetric {
  avgLatencyMs: number;
  successRate: number;
  sampleCount: number;
}

export interface FirecrawlKeyEntry {
  id: string;
  label: string;
  masked: string;
  source: "encrypted" | "worker-secret";
}

export interface AdminConfig {
  accounts: ProviderAccount[];
  providers: string[];
  combos: Combo[];
  keys: RouterKey[];
  firecrawlConfigured: boolean;
  firecrawlKeys?: FirecrawlKeyEntry[];
  usageSummary: UsageSummary;
  recentLogs: UsageLogEntry[];
  discoveredModels: string[];
  staleProviders?: string[];
  modelMetadata?: Record<string, ModelMetadata>;
  providerMetrics?: Record<string, ProviderMetric>;
}

export interface CreatedRouterKey {
  key: RouterKey;
  secret: string;
}
