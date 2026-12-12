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
  /** A per-account proxy URL is stored (encrypted; the URL itself is never exposed). */
  hasProxy: boolean;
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
  /** null = every model; array = only these client-visible model ids. */
  allowedModels: string[] | null;
}

export const TOKEN_SAVER_LIMITS = {
  minSize: { min: 0, max: 65_536 },
  recentCap: { min: 512, max: 1_048_576 },
  oldCap: { min: 256, max: 1_048_576 },
} as const;

export interface TokenSaverSettings {
  enabled: boolean;
  minSize: number;
  recentCap: number;
  oldCap: number;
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
  savedTokensToday: number;
  savedTokensTotal: number;
}

export interface UsageLogEntry {
  requestId: string;
  accountId?: string | null;
  routerKeyId?: string | null;
  keyName?: string | null;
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
  savedChars: number;
  savedTokens: number;
  compressionFailures: number;
  createdAt: number;
}

export interface ModelMetadata {
  contextLength?: number;
  promptPricePerM?: number;
  completionPricePerM?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  /** Image generation (upstream output_modalities or static table). */
  supportsImageGen?: boolean;
  /** Client-facing class for /v1/models filters and dashboard badges. */
  tier?: "free" | "paid";
  kind?: "chat" | "image" | "embedding";
  /** Display name / description as published by the upstream catalog. */
  name?: string;
  description?: string;
  maxCompletionTokens?: number;
  supportedParameters?: string[];
}

export interface ProviderMetric {
  avgLatencyMs: number;
  successRate: number;
  sampleCount: number;
}

export interface TopologyToken {
  keyId: string;
  keyName: string;
  totalRequests: number;
  successRate: number;
  comboCounts: Record<string, number>;
  providerCounts: Record<string, number>;
}

export interface TopologyProvider {
  provider: string;
  label: string;
  requestCount: number;
  cooldownUntilMs: number | null;
}

export interface TopologyData {
  tokens: TopologyToken[];
  providers: TopologyProvider[];
  totalRequests: number;
  successRate: number;
  combos: string[];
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
  tokenSaver: TokenSaverSettings;
  usageSummary: UsageSummary;
  recentLogs: UsageLogEntry[];
  discoveredModels: string[];
  staleProviders?: string[];
  modelMetadata?: Record<string, ModelMetadata>;
  providerMetrics?: Record<string, ProviderMetric>;
  topology?: TopologyData;
}

export interface CreatedRouterKey {
  key: RouterKey;
  secret: string;
}
