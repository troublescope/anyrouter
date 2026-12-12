-- Per-account proxy URL for provider egress, stored as an AES-256-GCM
-- envelope JSON ({iv, ciphertext}) like provider credentials, with the
-- account id + ":proxy" as AAD. NULL means no per-account proxy; the
-- PROVIDER_PROXIES secret map and DEFAULT_PROXY_URL var still apply as
-- fallbacks (see src/net/proxy-config.ts).
ALTER TABLE provider_accounts ADD COLUMN proxy_url TEXT;
