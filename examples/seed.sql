-- Example config only; apply separately from the migrations. Change upstream model IDs as needed.
INSERT INTO provider_accounts (id, provider, secret_ref) VALUES
  ('openai-primary', 'openai', 'openai-primary'),
  ('anthropic-primary', 'anthropic', 'anthropic-primary')
ON CONFLICT (id) DO NOTHING;

INSERT INTO models (id) VALUES ('router-default'), ('openai-mini'), ('claude-sonnet')
ON CONFLICT (id) DO NOTHING;

INSERT INTO model_routes (model_id, priority, account_id, upstream_model) VALUES
  ('router-default', 1, 'openai-primary', 'gpt-4.1-mini'),
  ('router-default', 2, 'anthropic-primary', 'claude-sonnet-4-6'),
  ('openai-mini', 1, 'openai-primary', 'gpt-4.1-mini'),
  ('claude-sonnet', 1, 'anthropic-primary', 'claude-sonnet-4-6')
ON CONFLICT (model_id, priority) DO NOTHING;
