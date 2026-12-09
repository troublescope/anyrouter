import type { ProviderName } from "../providers/types";

export const COMBO_STRATEGIES = ["priority", "round_robin", "weighted", "fastest", "cheapest"] as const;
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number];

export const MAX_CUSTOM_MODELS = 1000;
export const DEFAULT_CUSTOM_TIMEOUT_MS = 25_000;
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
export const CUSTOM_PROVIDER_TYPES = ["openai-compatible", "anthropic-compatible"] as const;
export type CustomProviderType = (typeof CUSTOM_PROVIDER_TYPES)[number];
export const isCustomProviderType = (type: string): type is CustomProviderType =>
  CUSTOM_PROVIDER_TYPES.some((value) => value === type);

export interface CustomProviderModel {
  id: string;
  alias?: string;
  context_length?: number;
  supports_tools?: boolean;
  supports_vision?: boolean;
  supports_reasoning?: boolean;
}

export interface CustomProviderSettings {
  base_url: string;
  auth_style: "bearer" | "x-api-key";
  anthropic_version?: string;
  request_timeout_ms: number;
  models_source: "manual" | "fetch";
  models: CustomProviderModel[];
}

export interface ProviderAccount {
  id: string;
  label: string;
  provider: ProviderName;
  enabled: boolean;
  credentialSource: "encrypted" | "worker-secret" | "missing";
  cooldownUntilMs: number | null;
  cooldownStatus: number | null;
  needsReauth: boolean;
  custom?: CustomProviderSettings & { has_extra_headers: boolean };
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
  accountId?: string | null;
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
