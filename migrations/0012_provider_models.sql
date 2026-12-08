-- Per-account model selection: which of a provider account's catalog models
-- are active (listed + routable). No rows for an account = all catalog models
-- active (default). Once rows exist, only enabled rows are active; new
-- upstream models start inactive until picked in the admin UI.
CREATE TABLE provider_models (
  account_id TEXT NOT NULL REFERENCES provider_accounts(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 500),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  PRIMARY KEY (account_id, model_id)
) STRICT;
