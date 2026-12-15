ALTER TABLE usage_logs ADD COLUMN error_reason TEXT;
ALTER TABLE usage_logs ADD COLUMN intended_target TEXT;
-- Keep terminal detail available beyond the latest twenty logs.
CREATE INDEX usage_router_failures ON usage_logs(created_at)
WHERE coalesce(json_array_length(attempts),0)=0 AND (attempts IS NOT NULL OR coalesce(account_id,provider,'')='');
CREATE INDEX usage_client_aborts ON usage_logs(created_at) WHERE http_status=499;
