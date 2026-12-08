ALTER TABLE models ADD COLUMN strategy TEXT NOT NULL DEFAULT 'priority'
  CHECK (strategy IN ('priority', 'round_robin', 'weighted', 'fastest', 'cheapest'));

UPDATE models SET strategy = 'fastest' WHERE id = 'auto-fastest';
UPDATE models SET strategy = 'cheapest' WHERE id = 'auto-free';

-- Preserve existing priorities, but allow equal priorities on distinct targets.
CREATE TABLE model_routes_routing (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 8),
  account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  upstream_model TEXT NOT NULL CHECK (length(upstream_model) BETWEEN 1 AND 200),
  weight INTEGER NOT NULL DEFAULT 1 CHECK (weight BETWEEN 1 AND 1000),
  PRIMARY KEY (model_id, account_id, upstream_model)
) STRICT;

INSERT INTO model_routes_routing (model_id, priority, account_id, upstream_model)
SELECT model_id, priority, account_id, upstream_model FROM model_routes;

DROP TABLE model_routes;
ALTER TABLE model_routes_routing RENAME TO model_routes;
CREATE INDEX model_routes_account ON model_routes (account_id);
CREATE INDEX model_routes_priority ON model_routes (model_id, priority);
