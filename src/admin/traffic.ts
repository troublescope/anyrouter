import type { TrafficData, TrafficRange, TrafficRow, UsageLogEntry } from "./contracts";
import { rejected, unavailable } from './contracts';
import { failureReason, terminalId } from '../usage';

export type LogRow = Omit<UsageLogEntry, "streamed"> & { streamed: number; attemptsJson: string | null };
export const logQuery = `SELECT request_id AS requestId, account_id AS accountId, router_key_id AS routerKeyId,
  coalesce(token_name,(SELECT label FROM router_keys WHERE router_keys.id = usage_logs.router_key_id)) AS keyName,
  requested_model AS requestedModel, provider, upstream_model AS upstreamModel, error_reason AS reason, intended_target AS intendedTarget,
  attempts AS attemptsJson, http_status AS httpStatus, error_code AS errorCode, endpoint_detail AS endpointDetail, streamed, latency_ms AS latencyMs,
  prompt_tokens AS promptTokens, completion_tokens AS completionTokens, cached_tokens AS cachedTokens,
  cost_usd_micros AS costUsdMicros, saved_tokens AS savedTokens, saved_chars AS savedChars,
  compression_failures AS compressionFailures, created_at AS createdAt FROM usage_logs`;
export function readLog({ attemptsJson, ...row }: LogRow): UsageLogEntry {
  const log: UsageLogEntry = { ...row, attempts: attemptsJson ? JSON.parse(attemptsJson) : undefined, streamed: row.streamed === 1 };
  log.terminalId = terminalId(log);
  if (log.httpStatus >= 400) log.reason ??= failureReason(log.errorCode,!!log.terminalId);
  return log;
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
    db.prepare(`WITH adjustments AS (
      SELECT created_at/60 AS minute, coalesce(router_key_id,'') AS key_id,
        coalesce(json_extract(attempts,'$[#-1].accountId'),account_id,provider) AS provider_id, 1 AS final,
        sum(http_status=499) AS cancelled,
        sum(CASE WHEN http_status=499 THEN coalesce(json_extract(attempts,'$[#-1].latencyMs'),latency_ms) ELSE 0 END) AS elapsed,
        sum(http_status<400 AND cost_usd_micros=0) AS free
      FROM usage_logs WHERE (http_status=499 OR (cost_usd_micros=0 AND (upstream_model LIKE '%:free' OR json_extract(attempts,'$[#-1].free')=1)))
        AND created_at>=?1*60 AND created_at<?3*60 GROUP BY 1,2,3
    ) SELECT CAST((minute - ?1) / ?2 AS INTEGER) AS bucket, key_id AS keyId, provider_id AS providerId, final,
      sum(requests) AS count, sum(errors) AS errors, sum(latency) AS latency, sum(provider_latency-coalesce(elapsed,0)) AS providerLatency,
      sum(cost) AS cost, sum(priced) AS priced, sum(saved) AS saved, NULL AS target, NULL AS reason, NULL AS code, NULL AS latest, sum(cancelled) AS cancellations, sum(free) AS free
      FROM traffic_minutes LEFT JOIN adjustments USING(minute,key_id,provider_id,final) WHERE minute >= ?1 AND minute < ?3 AND provider_id != '' GROUP BY 1,2,3,4
      UNION ALL
      SELECT CAST((created_at/60-?1)/?2 AS INTEGER), coalesce(router_key_id,''),
        CASE WHEN http_status<400 THEN '' WHEN error_code='no_provider' THEN '${unavailable}'
          WHEN attempts IS NULL AND (error_code LIKE 'upstream_%' OR error_code='stream_incomplete') THEN ''
          ELSE '${rejected}' END, 1, count(*), sum(http_status>=400), sum(latency_ms), 0,
        coalesce(sum(cost_usd_micros),0), count(cost_usd_micros), sum(saved_tokens),
        coalesce(intended_target,requested_model), error_reason, error_code, max(created_at), NULL, NULL
      FROM usage_logs WHERE created_at >= ?1*60 AND created_at < ?3*60
        AND coalesce(json_array_length(attempts),0)=0 AND (attempts IS NOT NULL OR coalesce(account_id,provider,'')='')
      GROUP BY 1,2,3,4,12,14 ORDER BY 1,15`).bind(start, minutes, start + size * minutes),
    db.prepare(`${logQuery} WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 20`)
      .bind(start * 60, (start + size * minutes) * 60),
    incremental ? db.prepare(`SELECT rowid AS seq, request_id AS requestId, router_key_id AS routerKeyId,
      account_id AS accountId, provider, attempts AS attemptsJson, error_code AS errorCode, http_status AS httpStatus, latency_ms AS latencyMs
      FROM usage_logs WHERE rowid > ? AND created_at >= ? AND created_at < ? ORDER BY rowid LIMIT 500`)
      .bind(cursor, start * 60, (start + size * minutes) * 60)
      : db.prepare("SELECT coalesce(max(rowid),0) AS seq FROM usage_logs"),
  ]);
  const logs = (latest!.results as LogRow[]).map(readLog);
  const records = page!.results as (LogRow & {seq:number})[];
  const events = incremental ? records.map(readLog) : logs.filter(row => row.createdAt >= now/1000-20);
  const data: TrafficData = {
    cursor: records.at(-1)?.seq ?? cursor,
    start: start * 60, step: minutes * 60, size, logs,
    rows: (groups!.results as TrafficRow[]).map(({code,latest,target,reason,...row}) =>
      latest && row.errors ? {...row,latest,code:code ?? undefined,target,reason:reason ?? failureReason(code ?? null,!!row.providerId)} : row),
    events: events.map(row => ({ requestId: row.requestId, keyId: row.routerKeyId ?? "", terminalId:row.terminalId,
      attempts: row.terminalId ? [] : row.attempts?.length ? row.attempts : [{accountId:row.accountId ?? row.provider ?? "",status:row.httpStatus,latencyMs:row.latencyMs}] })),
  };
  if (!incremental) entries.set(range, { expires: now + 5000, data });
  cache.set(db, entries);
  return data;
}
