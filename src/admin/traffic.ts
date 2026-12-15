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

export async function traffic(db: D1Database, range: TrafficRange, cursor = NaN): Promise<TrafficData> {
  const now = Date.now();
  const entries = cache.get(db) ?? new Map<TrafficRange, { expires: number; data: TrafficData }>();
  const hit = entries.get(range);
  const [size, minutes] = windows[range];
  const start = Math.floor(now / 60000) + 1 - size * minutes;
  const incremental = Number.isSafeInteger(cursor) && cursor >= 0;
  if (!incremental && hit && hit.expires > now && hit.data.start === start * 60) return hit.data;
  // The log panel is bounded and sorted by timestamp. Playback follows insertion
  // order instead, so late writes and bursts don't disappear behind that limit.
  const [groups, latest, page] = await db.batch<TrafficRow | LogRow | {seq:number}>([
    db.prepare(`SELECT CAST((minute - ?1) / ?2 AS INTEGER) AS bucket, key_id AS keyId, provider_id AS providerId, final,
      sum(requests) AS count, sum(errors) AS errors, sum(latency) AS latency, sum(provider_latency) AS providerLatency,
      sum(cost) AS cost, sum(priced) AS priced, sum(saved) AS saved
      FROM traffic_minutes WHERE minute >= ?1 AND minute < ?3 GROUP BY 1,2,3,4`).bind(start, minutes, start + size * minutes),
    db.prepare(`${logQuery} WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 20`)
      .bind(start * 60, (start + size * minutes) * 60),
    incremental ? db.prepare(`SELECT rowid AS seq, request_id AS requestId, router_key_id AS routerKeyId,
      account_id AS accountId, provider, attempts AS attemptsJson, http_status AS httpStatus, latency_ms AS latencyMs
      FROM usage_logs WHERE rowid > ? AND created_at >= ? AND created_at < ? ORDER BY rowid LIMIT 500`)
      .bind(cursor, start * 60, (start + size * minutes) * 60)
      : db.prepare("SELECT coalesce(max(rowid),0) AS seq FROM usage_logs"),
  ]);
  const logs = (latest!.results as LogRow[]).map(readLog);
  const records = page!.results as (LogRow & {seq:number})[];
  const events = incremental ? records.map(readLog) : logs.filter(row => row.createdAt >= now/1000-20);
  const data: TrafficData = {
    cursor: records.at(-1)?.seq ?? cursor,
    start: start * 60, step: minutes * 60, size, rows: groups!.results as TrafficRow[], logs,
    events: events.map(row => ({ requestId: row.requestId, keyId: row.routerKeyId ?? "",
      attempts: row.attempts?.length ? row.attempts : [{accountId:row.accountId ?? row.provider ?? "",status:row.httpStatus,latencyMs:row.latencyMs}] })),
  };
  if (!incremental) entries.set(range, { expires: now + 5000, data });
  cache.set(db, entries);
  return data;
}
