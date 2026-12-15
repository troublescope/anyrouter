ALTER TABLE provider_accounts ADD COLUMN upstream_api_type TEXT
  CHECK (upstream_api_type IN ('chat_completions', 'responses'));
ALTER TABLE provider_accounts ADD COLUMN strip_unsupported INTEGER NOT NULL DEFAULT 0
  CHECK (strip_unsupported IN (0, 1));
