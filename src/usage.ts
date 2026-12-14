import type { UpstreamUsage } from "./providers/types";
import type { TrafficAttempt } from "./admin/contracts";

export interface UsageLogInput {
  attempts?: TrafficAttempt[];
  requestId: string;
  routerKeyId: string | null;
  accountId: string | null;
  requestedModel: string;
  provider: string | null;
  upstreamModel: string | null;
  httpStatus: number;
  errorCode: string | null;
  endpointDetail?: string;
  streamed: boolean;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  costUsdMicros: number | null;
  bodySizeBucket?: string | null;
  savedTokens?: number;
  savedChars?: number;
  compressionFailures?: number;
}

const COUNTER_KEYS = ["rejected_busy", "large_requests"] as const;
type CounterKey = (typeof COUNTER_KEYS)[number];
const counters: Record<CounterKey, number> = { rejected_busy: 0, large_requests: 0 };
const sizeBuckets = new Map<string, number>();

export function bumpCounter(key: CounterKey): number {
  counters[key] += 1;
  return counters[key];
}

export function bumpSizeBucket(bucket: string): number {
  const next = (sizeBuckets.get(bucket) ?? 0) + 1;
  sizeBuckets.set(bucket, next);
  return next;
}

export function usageCounters(): { rejected_busy: number; large_requests: number; sizeBuckets: Record<string, number> } {
  return { ...counters, sizeBuckets: Object.fromEntries(sizeBuckets) };
}

export function extractUsageMetrics(
  usage: UpstreamUsage | undefined,
  upstreamModel: string | null,
): { promptTokens: number | null; completionTokens: number | null; cachedTokens: number | null; costUsdMicros: number | null } {
  if (!usage) return { promptTokens: null, completionTokens: null, cachedTokens: null, costUsdMicros: null };
  const promptTokens = typeof usage.prompt_tokens === "number" && usage.prompt_tokens >= 0 ? Math.round(usage.prompt_tokens) : null;
  const completionTokens = typeof usage.completion_tokens === "number" && usage.completion_tokens >= 0 ? Math.round(usage.completion_tokens) : null;
  const rawCached = usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens;
  const cachedTokens = typeof rawCached === "number" && rawCached >= 0 ? Math.round(rawCached) : null;
  const rawCreation = usage.prompt_tokens_details?.cache_creation_input_tokens ?? usage.cache_creation_input_tokens;
  const cacheCreationTokens = typeof rawCreation === "number" && rawCreation >= 0 ? Math.round(rawCreation) : 0;

  let costUsdMicros: number | null = null;
  if (typeof usage.buyer_cost_micro === "number" && usage.buyer_cost_micro >= 0) {
    costUsdMicros = Math.round(usage.buyer_cost_micro);
  } else if (typeof usage.cost === "number" && usage.cost >= 0) {
    costUsdMicros = Math.round(usage.cost * 1_000_000);
  } else if (promptTokens !== null || completionTokens !== null) {
    costUsdMicros = estimateCostMicros(upstreamModel, promptTokens ?? 0, completionTokens ?? 0, cachedTokens ?? 0, cacheCreationTokens);
  }
  return { promptTokens, completionTokens, cachedTokens, costUsdMicros };
}

function modelRates(model: string | null): [number, number, boolean] {
  const name = (model ?? "").toLowerCase();
  if (name.endsWith(":free")) return [0, 0, false];
  const isAnthropic = /claude|opus|sonnet|haiku/.test(name);
  const [inRate, outRate] = /opus|gpt-5|gpt-4\.5|o1|o3(?!-mini)/.test(name) ? [15, 75]
    : /sonnet|gpt-4o(?!-mini)|pro|5\.4/.test(name) ? [3, 15]
    : [0.15, 0.6];
  return [inRate, outRate, isAnthropic];
}

function estimateCostMicros(model: string | null, prompt: number, completion: number, cached: number, cacheCreation = 0): number {
  const [inRate, outRate, isAnthropic] = modelRates(model);
  if (inRate === 0 && outRate === 0) return 0;
  // Anthropic bills cache_read at 10% and cache_creation at 125%; OpenAI/others bill cached at 25%.
  const cacheReadMultiplier = isAnthropic ? 0.1 : 0.25;
  const uncachedPrompt = Math.max(0, prompt - cached - cacheCreation);
  const usd = (
    uncachedPrompt * inRate +
    cached * inRate * cacheReadMultiplier +
    cacheCreation * inRate * 1.25 +
    completion * outRate
  ) / 1_000_000;
  return Math.max(0, Math.round(usd * 1_000_000));
}

const INSERT_USAGE = `INSERT OR IGNORE INTO usage_logs (
  request_id, router_key_id, account_id, requested_model, provider, upstream_model,
  http_status, error_code, streamed, latency_ms, prompt_tokens, completion_tokens, cached_tokens, cost_usd_micros,
  saved_tokens, saved_chars, compression_failures, endpoint_detail, attempts
) SELECT json_extract(entry.value, '$.requestId'),
  (SELECT id FROM router_keys WHERE id = json_extract(entry.value, '$.routerKeyId')),
  (SELECT id FROM provider_accounts WHERE id = json_extract(entry.value, '$.accountId')),
  json_extract(entry.value, '$.requestedModel'), json_extract(entry.value, '$.provider'),
  json_extract(entry.value, '$.upstreamModel'), json_extract(entry.value, '$.httpStatus'),
  json_extract(entry.value, '$.errorCode'), json_extract(entry.value, '$.streamed'),
  MAX(0, json_extract(entry.value, '$.latencyMs')), json_extract(entry.value, '$.promptTokens'),
  json_extract(entry.value, '$.completionTokens'), json_extract(entry.value, '$.cachedTokens'),
  json_extract(entry.value, '$.costUsdMicros'),
  COALESCE(json_extract(entry.value, '$.savedTokens'), 0),
  COALESCE(json_extract(entry.value, '$.savedChars'), 0),
  COALESCE(json_extract(entry.value, '$.compressionFailures'), 0),
  json_extract(entry.value, '$.endpointDetail'), json_extract(entry.value, '$.attempts') FROM json_each(?) entry`;

const pendingUsage = new WeakMap<D1Database, UsageLogInput[]>();
const MAX_BATCH_ROWS = 32;
const BATCH_WINDOW_MS = 25;

export function enqueueUsageLog(db: D1Database, entry: UsageLogInput, waitUntil?: (promise: Promise<unknown>) => void): void {
  const pending = pendingUsage.get(db);
  if (pending && pending.length < MAX_BATCH_ROWS) {
    pending.push(entry);
    return;
  }
  const batch = [entry];
  pendingUsage.set(db, batch);
  // Only share plain rows across requests. The request that starts a batch owns its timer and D1 I/O.
  const task = (async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, BATCH_WINDOW_MS));
    if (pendingUsage.get(db) === batch) pendingUsage.delete(db);
    try {
      await db.prepare(INSERT_USAGE).bind(JSON.stringify(batch)).run();
    } catch {
      console.warn(JSON.stringify({ message: "usage_batch_write_failed", rows: batch.length }));
    }
  })();
  waitUntil?.(task);
}
