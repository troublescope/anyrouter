ALTER TABLE usage_logs ADD COLUMN attempts TEXT;

-- One final outcome per client request. Earlier targets contribute only to their own flows.
CREATE TABLE traffic_minutes (
  minute INTEGER NOT NULL, key_id TEXT NOT NULL, provider_id TEXT NOT NULL, final INTEGER NOT NULL,
  requests INTEGER NOT NULL, errors INTEGER NOT NULL, latency INTEGER NOT NULL, provider_latency INTEGER NOT NULL,
  cost INTEGER NOT NULL, priced INTEGER NOT NULL, saved INTEGER NOT NULL,
  PRIMARY KEY (minute, key_id, provider_id, final)
) WITHOUT ROWID;

INSERT INTO traffic_minutes
SELECT created_at / 60, coalesce(router_key_id,''), coalesce(account_id,provider,''), 1,
  count(*), sum(http_status >= 400), sum(latency_ms), sum(latency_ms),
  coalesce(sum(cost_usd_micros),0), count(cost_usd_micros), sum(saved_tokens)
FROM usage_logs WHERE created_at >= unixepoch() - 604800 GROUP BY 1,2,3;

CREATE TRIGGER traffic_insert AFTER INSERT ON usage_logs BEGIN
  INSERT INTO traffic_minutes
  SELECT NEW.created_at / 60, coalesce(NEW.router_key_id,''),
    coalesce(json_extract(a.value,'$.accountId'), CASE WHEN NEW.attempts IS NULL THEN coalesce(NEW.account_id,NEW.provider) END,''),
    a.key IS NULL OR a.key = json_array_length(NEW.attempts)-1, 1,
    coalesce(json_extract(a.value,'$.status'),NEW.http_status) >= 400, NEW.latency_ms,
    coalesce(json_extract(a.value,'$.latencyMs'),NEW.latency_ms),
    CASE WHEN a.key < json_array_length(NEW.attempts)-1 THEN 0 ELSE coalesce(NEW.cost_usd_micros,0) END,
    CASE WHEN a.key < json_array_length(NEW.attempts)-1 THEN 0 ELSE NEW.cost_usd_micros IS NOT NULL END,
    CASE WHEN a.key < json_array_length(NEW.attempts)-1 THEN 0 ELSE NEW.saved_tokens END
  FROM (SELECT 1) LEFT JOIN json_each(NEW.attempts) a ON true WHERE true
  ON CONFLICT DO UPDATE SET requests=requests+1, errors=errors+excluded.errors,
    latency=latency+excluded.latency, provider_latency=provider_latency+excluded.provider_latency,
    cost=cost+excluded.cost, priced=priced+excluded.priced, saved=saved+excluded.saved;
END;
