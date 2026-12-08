ALTER TABLE usage_logs ADD COLUMN cached_tokens INTEGER CHECK (cached_tokens >= 0);
