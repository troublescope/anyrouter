-- Bounded, redacted endpoint-switch diagnostic. A recovered request is still a success.
ALTER TABLE usage_logs ADD COLUMN endpoint_detail TEXT;
