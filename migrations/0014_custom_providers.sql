-- Configured provider types share the existing account, route, and credential tables.
-- The optional extra_headers value inside custom_config is an encrypted envelope.
ALTER TABLE provider_accounts ADD COLUMN custom_config TEXT
  CHECK (custom_config IS NULL OR (
    provider IN ('openai-compatible', 'anthropic-compatible') AND json_valid(custom_config) AND json_type(custom_config) = 'object'
  ));
