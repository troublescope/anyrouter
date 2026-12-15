-- Empty provider denotes a model-wide price. Keep each feed independently so
-- removing a manual override immediately exposes the current automatic price.
CREATE TABLE model_pricing (
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  input_per_m REAL NOT NULL CHECK (input_per_m >= 0),
  output_per_m REAL NOT NULL CHECK (output_per_m >= 0),
  cache_read_per_m REAL CHECK (cache_read_per_m >= 0),
  cache_write_per_m REAL CHECK (cache_write_per_m >= 0),
  source TEXT NOT NULL CHECK (source IN ('manual','litellm','openrouter')),
  is_override INTEGER NOT NULL DEFAULT 0 CHECK (is_override IN (0,1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (model_id, provider, source)
) STRICT;

CREATE TABLE pricing_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1), next_sync INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO pricing_sync (id) VALUES (1);

ALTER TABLE usage_logs ADD COLUMN token_name TEXT;
ALTER TABLE usage_logs ADD COLUMN cache_write_tokens INTEGER CHECK (cache_write_tokens >= 0);
ALTER TABLE usage_logs ADD COLUMN cost_usd REAL CHECK (cost_usd >= 0);
ALTER TABLE usage_logs ADD COLUMN price_snapshot TEXT CHECK (json_valid(price_snapshot) OR price_snapshot IS NULL);
ALTER TABLE usage_logs ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0,1));
-- Preserve the original traffic contract (prompt_tokens includes cache writes).
ALTER TABLE usage_logs ADD COLUMN input_tokens INTEGER AS (prompt_tokens - coalesce(cache_write_tokens,0)) VIRTUAL;
ALTER TABLE usage_logs ADD COLUMN output_tokens INTEGER AS (completion_tokens) VIRTUAL;
ALTER TABLE usage_logs ADD COLUMN model TEXT AS (coalesce(upstream_model,requested_model)) VIRTUAL;
ALTER TABLE usage_logs ADD COLUMN status INTEGER AS (http_status) VIRTUAL;
ALTER TABLE usage_logs ADD COLUMN id TEXT AS (request_id) VIRTUAL;

ALTER TABLE router_keys ADD COLUMN daily_usd REAL CHECK (daily_usd > 0);
ALTER TABLE router_keys ADD COLUMN monthly_usd REAL CHECK (monthly_usd > 0);
ALTER TABLE router_keys ADD COLUMN budget_action TEXT NOT NULL DEFAULT 'warn' CHECK (budget_action IN ('warn','block'));
