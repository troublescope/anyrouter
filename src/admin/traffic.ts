import type { TrafficData, TrafficRange, TrafficRow, UsageLogEntry } from "./contracts";

export type LogRow = Omit<UsageLogEntry, "streamed"> & { streamed: number; attemptsJson: string | null };
export const logQuery = `SELECT request_id AS requestId, account_id AS accountId, router_key_id AS routerKeyId,
  (SELECT label FROM router_keys WHERE router_keys.id = usage_logs.router_key_id) AS keyName,
  requested_model AS requestedModel, provider, upstream_model AS upstreamModel,
  attempts AS attemptsJson, http_status AS httpStatus, error_code AS errorCode, endpoint_detail AS endpointDetail, streamed, latency_ms AS latencyMs,
  prompt_tokens AS promptTokens, completion_tokens AS completionTokens, cached_tokens AS cachedTokens,
  cost_usd_micros AS costUsdMicros, saved_tokens AS savedTokens, saved_chars AS savedChars,
  compression_failures AS compressionFailures, created_at AS createdAt FROM usage_logs`;
export function readLog({ attemptsJson, ...row }: LogRow): UsageLogEntry {
  return { ...row, attempts: attemptsJson ? JSON.parse(attemptsJson) : undefined, streamed: row.streamed === 1 };
}

const windows = { "1h": [30, 2], "24h": [48, 30], "7d": [42, 240] } as const;
const cache = new WeakMap<D1Database, Map<TrafficRange, { expires: number; data: TrafficData }>>();

export async function traffic(db: D1Database, range: TrafficRange): Promise<TrafficData> {
  const now = Date.now();
  const entries = cache.get(db) ?? new Map<TrafficRange, { expires: number; data: TrafficData }>();
  const hit = entries.get(range);
  const [size, minutes] = windows[range];
  const start = Math.floor(now / 60000) + 1 - size * minutes;
  if (hit && hit.expires > now && hit.data.start === start * 60) return hit.data;
  const [groups, latest] = await db.batch<TrafficRow | LogRow>([
    db.prepare(`SELECT CAST((minute - ?1) / ?2 AS INTEGER) AS bucket, key_id AS keyId, provider_id AS providerId, final,
      sum(requests) AS count, sum(errors) AS errors, sum(latency) AS latency, sum(provider_latency) AS providerLatency,
      sum(cost) AS cost, sum(priced) AS priced, sum(saved) AS saved
      FROM traffic_minutes WHERE minute >= ?1 AND minute < ?3 GROUP BY 1,2,3,4`).bind(start, minutes, start + size * minutes),
    db.prepare(`${logQuery} WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 20`)
      .bind(start * 60, (start + size * minutes) * 60),
  ]);
  const logs = (latest!.results as LogRow[]).map(readLog);
  const data: TrafficData = {
    start: start * 60, step: minutes * 60, size, rows: groups!.results as TrafficRow[], logs,
    events: logs.filter(row => row.createdAt >= now/1000-20).map(row => ({ requestId: row.requestId, keyId: row.routerKeyId ?? "", attempts: row.attempts ?? [] })),
  };
  entries.set(range, { expires: now + 15000, data });
  cache.set(db, entries);
  return data;
}
