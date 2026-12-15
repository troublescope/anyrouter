import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const pkg = require.resolve('wrangler/package.json');
const cli = resolve(dirname(pkg),require(pkg).bin.wrangler);
const since = process.argv[2];
const start = since ? Math.floor(Date.parse(since)/1000) : Math.floor(Date.now()/1000)-86400;
if (!Number.isSafeInteger(start) || (since && !since.endsWith('Z'))) throw Error('Expected UTC deployment timestamp, e.g. 2026-12-15T12:00:00Z');
const end = start + 86400;
console.log('UTC window:',new Date(start*1000).toISOString(),'to',new Date(end*1000).toISOString());
const sql = `WITH logs AS (
  SELECT requested_model, http_status, error_code, attempts, streamed,
    strftime('%Y-%m-%d %H:00',created_at,'unixepoch') AS hour
  FROM usage_logs WHERE created_at >= ${start} AND created_at < ${end}
), samples AS (
  SELECT requested_model, http_status, error_code, json_extract(a.value,'$.status') AS status,
    json_extract(a.value,'$.stream.subtype') AS subtype,
    json_extract(a.value,'$.cooldownOverride') AS early,
    a.key=json_array_length(attempts)-1 AS last
  FROM logs JOIN json_each(logs.attempts) a WHERE streamed=1 OR attempts LIKE '%cooldownOverride%'
), totals AS (
  SELECT *,hour AS period FROM logs UNION ALL SELECT *,'TOTAL' FROM logs
)
SELECT period, count(*) AS requests, count(*) FILTER(WHERE http_status>=400) AS errors,
  round(100.0*avg(http_status>=400),3) AS error_pct,
  count(*) FILTER(WHERE error_code='no_provider') AS no_provider,
  count(*) FILTER(WHERE error_code='stream_incomplete') AS incomplete,
  count(*) FILTER(WHERE error_code='client_disconnected') AS client_aborts,
  count(*) FILTER(WHERE attempts LIKE '%"cooldownOverride":true%') AS override_requests
FROM totals GROUP BY period ORDER BY period;
`;
const prefix = sql.slice(0,sql.indexOf(', totals AS'));
const queries = [sql, `${prefix}
SELECT requested_model, coalesce(subtype,'legacy/unknown') AS subtype,
  count(*) AS attempts, count(*) FILTER(WHERE status<400) AS warnings,
  count(*) FILTER(WHERE last AND error_code='stream_incomplete') AS final_incomplete,
  count(*) FILTER(WHERE NOT last AND http_status<400 AND status>=400) AS recovered
FROM samples WHERE subtype IS NOT NULL OR (last AND error_code='stream_incomplete') GROUP BY 1,2 ORDER BY 3 DESC;`,
`${prefix} SELECT count(*) AS override_attempts,count(*) FILTER(WHERE status<400) AS succeeded,
  count(*) FILTER(WHERE status>=400) AS failed FROM samples WHERE early=1;`];
const results = JSON.parse(execFileSync(process.execPath,[cli,'d1','execute','DB','--remote','--json','--command',queries.join('\n')],{encoding:'utf8',maxBuffer:8*1024*1024}));
for (const result of results) console.table(result.results);
