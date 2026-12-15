import type { UpstreamUsage } from "./providers/types";
import type { ModelMetadata, TrafficAttempt } from "./admin/contracts";
import { rejected, unavailable } from './admin/contracts';

type Outcome = Pick<UsageLogInput, 'attempts'|'httpStatus'|'errorCode'|'provider'> & { accountId?:string|null };
export function terminalId(row:Outcome) {
  if (row.httpStatus < 400 || row.attempts?.length) return undefined;
  if (row.errorCode === 'no_provider') return unavailable;
  if (row.attempts || !row.accountId && !row.provider && !row.errorCode?.startsWith('upstream_') && row.errorCode !== 'stream_incomplete') return rejected;
}

export function failureReason(code:string|null, router:boolean) {
  switch (code) {
    case 'client_disconnected': return 'Client stopped the stream. Check client cancellation or timeout.';
    case 'no_provider': return 'Check enabled routes, credentials and cooldowns in Providers.';
    case 'invalid_api_key': return 'Check the router API key and its expiry.';
    case 'invalid_json': return 'Send a valid JSON request body.';
    case 'firecrawl_not_configured': return 'Configure Firecrawl or disable search.';
    case 'unsupported_parameter': return 'Check search and streaming parameters.';
    case 'rate_limit_exceeded': return router ? 'Router rate limit reached. Reduce the request rate.' : 'Provider rate limit reached. Retry later or add a fallback.';
    case 'model_not_found': return 'Verify the model alias and key scope.';
    case 'server_busy': return 'Large request slots are busy. Retry shortly.';
    case 'stream_incomplete': return 'Provider stream ended early. Retry or switch providers.';
    case 'upstream_timeout': return 'Provider timed out. Retry or add a fallback.';
    case 'body_too_large': return 'Reduce the request body to 1 MiB or less.';
    default: return router ? 'Check request parameters and model support.' : 'Check provider availability and request limits.';
  }
}

export interface UsageLogInput {
  reason?: string;
  intendedTarget?: string;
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
  rates?: ModelMetadata,
): { promptTokens: number | null; completionTokens: number | null; cachedTokens: number | null; costUsdMicros: number | null } {
  if (!usage) return { promptTokens: null, completionTokens: null, cachedTokens: null, costUsdMicros: null };
  const tokens = (value:unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const promptTokens = tokens(usage.prompt_tokens);
  const completionTokens = tokens(usage.completion_tokens);
  const rawCached = usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens;
  const cachedTokens = tokens(rawCached);
  const rawCreation = usage.prompt_tokens_details?.cache_creation_input_tokens ?? usage.cache_creation_input_tokens;
  const cacheCreationTokens = tokens(rawCreation ?? 0);

  let costUsdMicros: number | null = null;
  if (typeof usage.buyer_cost_micro === "number" && Number.isFinite(usage.buyer_cost_micro) && usage.buyer_cost_micro >= 0) {
    costUsdMicros = Math.round(usage.buyer_cost_micro);
  } else if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) {
    costUsdMicros = Math.round(usage.cost * 1_000_000);
  } else if (upstreamModel?.toLowerCase().endsWith(':free') || rates?.tier === 'free') {
    costUsdMicros = 0;
  } else if (rates && promptTokens !== null && completionTokens !== null && promptTokens+completionTokens > 0
    && cacheCreationTokens !== null && (rawCached == null || cachedTokens !== null)) {
    const cached = cachedTokens ?? 0;
    const free = rates.promptPricePerM === 0 && rates.completionPricePerM === 0;
    // USD per million tokens is numerically micro-USD per token. Round once.
    const charge = (tokens:number, rate?:number) => tokens === 0 ? 0 :
      tokens > 0 && rate !== undefined && rate >= 0 ? tokens * rate : NaN;
    const amount = charge(promptTokens-cached-cacheCreationTokens, rates.promptPricePerM)
      + charge(cached,rates.cacheReadPricePerM ?? (free ? 0 : undefined))
      + charge(cacheCreationTokens,rates.cacheWritePricePerM ?? (free ? 0 : undefined))
      + charge(completionTokens,rates.completionPricePerM);
    if (Number.isFinite(amount)) costUsdMicros = Math.round(amount);
  }
  return { promptTokens, completionTokens, cachedTokens, costUsdMicros:Number.isSafeInteger(costUsdMicros) ? costUsdMicros : null };
}

const INSERT_USAGE = `INSERT OR IGNORE INTO usage_logs (
  request_id, router_key_id, account_id, requested_model, provider, upstream_model,
  http_status, error_code, streamed, latency_ms, prompt_tokens, completion_tokens, cached_tokens, cost_usd_micros,
  saved_tokens, saved_chars, compression_failures, endpoint_detail, attempts, error_reason, intended_target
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
  json_extract(entry.value, '$.endpointDetail'), json_extract(entry.value, '$.attempts'),
  json_extract(entry.value, '$.reason'), json_extract(entry.value, '$.intendedTarget') FROM json_each(?) entry`;

const pendingUsage = new WeakMap<D1Database, UsageLogInput[]>();
const MAX_BATCH_ROWS = 32;
const BATCH_WINDOW_MS = 25;

export function enqueueUsageLog(db: D1Database, entry: UsageLogInput, waitUntil?: (promise: Promise<unknown>) => void): void {
  if (entry.httpStatus >= 400) entry.reason ??= failureReason(entry.errorCode, !!terminalId(entry));
  if (!terminalId(entry)) entry.intendedTarget = undefined;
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
