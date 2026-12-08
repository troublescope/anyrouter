export interface UpstreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_input_tokens?: number };
  buyer_cost_micro?: number;
  cost?: number;
}

export interface UsageLogInput {
  requestId: string;
  routerKeyId: string | null;
  accountId: string | null;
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

export async function writeUsageLog(db: D1Database, entry: UsageLogInput): Promise<void> {
  try {
    await db.prepare(`INSERT OR IGNORE INTO usage_logs (
      request_id, router_key_id, account_id, requested_model, provider, upstream_model,
      http_status, error_code, streamed, latency_ms, prompt_tokens, completion_tokens, cached_tokens, cost_usd_micros
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        entry.requestId,
        entry.routerKeyId,
        entry.accountId,
        entry.requestedModel,
        entry.provider,
        entry.upstreamModel,
        entry.httpStatus,
        entry.errorCode,
        Number(entry.streamed),
        Math.max(0, Math.round(entry.latencyMs)),
        entry.promptTokens,
        entry.completionTokens,
        entry.cachedTokens,
        entry.costUsdMicros,
      ).run();
  } catch {
    // Never fail user requests due to telemetry write errors.
  }
}

export async function updateUsageMetrics(
  db: D1Database,
  requestId: string,
  metrics: { promptTokens: number | null; completionTokens: number | null; cachedTokens: number | null; costUsdMicros: number | null },
  latencyMs: number,
): Promise<void> {
  try {
    await db.prepare(`UPDATE usage_logs
      SET prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, cost_usd_micros = ?, latency_ms = ?
      WHERE request_id = ?`)
      .bind(
        metrics.promptTokens,
        metrics.completionTokens,
        metrics.cachedTokens,
        metrics.costUsdMicros,
        Math.max(0, Math.round(latencyMs)),
        requestId,
      ).run();
  } catch {
    // Never fail user requests due to telemetry write errors.
  }
}
