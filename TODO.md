# TODO

Prioritized backend enhancements. Check items off as they ship; move finished
work out instead of leaving it checked forever.

## Next

- [ ] **CI + deploy from GitHub Actions** — no `.github/` today; `typecheck` +
      tests on every push, deploy with `wrangler-action`. Removes the need for
      the Termux/Android `workerd` shim patch (see README → Development).
      Priority: high — every deploy currently depends on that local hack.
- [ ] **`usage_logs` retention** — nothing prunes the table; one row per
      request grows D1 forever. Add a Cron Trigger: daily rollup to an
      aggregate table, then delete raw rows older than ~90 days.
- [ ] **Scheduled provider health probes** — health is purely reactive (learned
      only when real traffic fails). Cron-ping each account with a cheap model
      and feed results into the existing routing-health Durable Object.
- [ ] **Failure alerts** — breaker opens and 30-min reauth holds (401/403) are
      silent unless someone opens the dashboard. Webhook (Telegram/Discord) on
      reauth hold / repeated breaker opens.
- [ ] **Config export/import + credential-key rotation** — dashboard state
      lives only in D1, and rotating `ADMIN_CREDENTIALS_KEY` currently makes
      stored credentials unreadable. Export (secrets masked) + a re-encryption
      script/checklist.
- [ ] **Native Anthropic stream token capture** — built-in native Messages
      streams record status/latency only; tokens stay `NULL`, so cost/usage
      under-report. Inspect `message_start`/`message_delta` usage frames the
      way Anthropic-compatible streams already are.

## Later (protocol completeness)

- [ ] **`search=auto` with streaming** — currently `400` ("use stream=false").
      Claude Code streams by default, so search agents can't stream.
- [ ] **Responses `previous_response_id`** — currently rejected; the API is
      stateless and clients resend full history (token cost). Needs a stored
      response (KV/D1) with TTL and chain eviction.
- [ ] **Real `count_tokens`** — Anthropic/Gemini counts are `chars/4`
      estimates. Call the provider counter for native targets when available,
      keep the estimate as fallback.

## Deferred / skipped

- [ ] **Admin audit log** — *skipped for now.* Single-operator Basic-auth
      dashboard; low value until there are multiple admins or a compliance
      need. Revisit if admin auth ever becomes multi-user. (Requested
      explicitly: do not build this yet — it lives here so it's not forgotten.)

## Done

- [x] **Delete/clear revoked router keys** — revoked keys can be permanently
      deleted from the dashboard (per-key Delete, or "Clear revoked" for the
      whole history). Server enforces revoke-first (`409` for active keys);
      `usage_logs` rows survive with `router_key_id` set NULL.
