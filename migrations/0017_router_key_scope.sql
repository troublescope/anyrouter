-- Per-key model scope (ported from Floway's API-key upstream narrowing):
-- NULL means the key may use every model; a JSON array of client-visible
-- model ids restricts the key to exactly those aliases. Enforcement is in
-- routeChat/passthrough (404 model_not_found outside the scope), matching
-- the unknown-model response so scope membership is not enumerable.
ALTER TABLE router_keys ADD COLUMN allowed_models TEXT
  CHECK (allowed_models IS NULL OR json_valid(allowed_models));
