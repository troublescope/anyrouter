import type { ProviderName } from "../providers/types";

export const COMBO_STRATEGIES = ["priority", "round_robin", "weighted", "fastest", "cheapest"] as const;
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number];

export const MAX_CUSTOM_MODELS = 1000;
export const DEFAULT_CUSTOM_TIMEOUT_MS = 25_000;
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
export const CUSTOM_PROVIDER_TYPES = ["openai-compatible", "anthropic-compatible"] as const;
export const selectableApiProviders = ['xingchi', 'openai', 'openrouter', 'opencode', 'fortytwo', 'megaseek', 'nvidia', 'numes', 'pirouter'];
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
  reasoning_efforts?: string[];
}

export interface CustomProviderSettings {
  prefix?: string;
  upstreamApiType?: "chat_completions" | "responses";
  base_url: string;
  auth_style: "bearer" | "x-api-key";
  anthropic_version?: string;
  request_timeout_ms: number;
  models_source: "manual" | "fetch";
  models: CustomProviderModel[];
}

export interface ProviderAccount {
  upstreamApiType?: CustomProviderSettings['upstreamApiType'];
  stripUnsupportedParameters?: boolean;
  degraded?: boolean;
  prefix?: string;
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
  dailyUsd?: number | null;
  monthlyUsd?: number | null;
  budgetAction?: 'warn' | 'block';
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
  pricedRequests?: number;
  cacheSavingsUsdMicros: number | null;
  savedTokensToday: number;
  savedTokensTotal: number;
}

export interface StreamMetrics {
  requestBytes: number;
  estimatedPromptTokens: number;
  bytesStreamed: number;
  durationMs: number;
  firstByteMs?: number;
  abortSide?: 'client' | 'upstream' | 'worker';
  subtype?: string;
}
export interface TrafficAttempt {
  accountId: string; latencyMs: number; status: number; cooldownOverride?: boolean; stream?: StreamMetrics; free?:boolean;
  upstreamError?: string;
  strippedParameters?: string[];
}
export const unavailable = '@no-provider';
export const rejected = '@router';
export const terminal = (id:string) => id === unavailable || id === rejected;
export interface TrafficStream { requestId: string; keyId: string; providerId: string; startedAt: number }
export type TrafficRange = "1h" | "24h" | "7d";
export interface TrafficRow {
  target?: string; reason?: string; code?: string; latest?: number;
  bucket: number; keyId: string; providerId: string; final: number;
  count: number; errors: number; latency: number; providerLatency: number;
  cancellations?: number; free?: number;
  cost: number; priced: number; saved: number;
}
export interface TrafficData {
  cursor?: number;
  streams?: TrafficStream[];
  start: number; step: number; size: number; rows: TrafficRow[];
  logs: UsageLogEntry[];
  events: { requestId: string; keyId: string; attempts: TrafficAttempt[]; terminalId?:string }[];
}

export interface UsageLogEntry {
  reason?: string | null;
  intendedTarget?: string | null;
  terminalId?: string;
  attempts?: TrafficAttempt[];
  requestId: string;
  accountId?: string | null;
  routerKeyId?: string | null;
  keyName?: string | null;
  requestedModel: string;
  provider: string | null;
  upstreamModel: string | null;
  httpStatus: number;
  errorCode: string | null;
  endpointDetail?: string | null;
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
  cacheReadPricePerM?: number;
  cacheWritePricePerM?: number;
  contextLength?: number;
  promptPricePerM?: number;
  completionPricePerM?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  reasoningEfforts?: string[];
  reasoningInferred?: boolean;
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
  breaker?: {window:number;minimum:number;percent:number};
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
export interface ModelPrice {
  model_id: string;
  provider: string;
  input_per_m: number;
  output_per_m: number;
  cache_read_per_m: number | null;
  cache_write_per_m: number | null;
  source: 'litellm' | 'openrouter' | 'manual';
  is_override: number;
  updated_at: number;
}

export type PriceInput = Omit<ModelPrice, 'source' | 'is_override' | 'updated_at'>;
export type SyncResult = { source: string; added: number; updated: number; failed: boolean };

export interface CostGroup {
  name: string;
  cost: number | null;
  tokens: number;
  unknown: number;
  requests: number;
}
export interface CostStats {
  today: number | null;
  week: number | null;
  month: number | null;
  daily: CostGroup[];
  models: CostGroup[];
  keys: CostGroup[];
  recent: {
    id: string; created_at: number; model: string; provider: string; token_name: string | null;
    status: number; input_tokens: number; output_tokens: number; cached_tokens: number;
    cache_write_tokens: number; cost_usd: number | null; estimated: number;
  }[];
}
