# Anyrouter backend architecture

Cloudflare Workers + Hono gateway for OpenAI Chat Completions, OpenAI Responses,
and Anthropic Messages, plus `/v1/models`, `/v1/webfetch`, MCP (`/mcp`), and a
Basic-auth admin dashboard (`/admin`).

## Request flow

```
client
  │
  ├─ app.use("*")                       src/index.ts:18-24   requestId (UUID), X-Request-Id, Cache-Control: no-store
  ├─ app.use("/v1/*")                   src/index.ts  Bearer or x-api-key → findRouterKey (D1) → routerKeyId
  │     └─ findRouterKey                src/storage.ts:19-26 regex ^Bearer +(ar_[0-9a-f]{64})$, SHA-256(token),
  │                                        SELECT id FROM router_keys WHERE key_hash=? AND not revoked/expired
  ├─ POST /v1/chat/completions          src/index.ts:38-79
  │     ├─ readJson (1 MiB cap)         src/api/json.ts:3-27 streaming byte counter, fatal UTF-8, JSON.parse
  │     ├─ chatSchema.safeParse         src/api/chat-schema.ts:40-79 (Zod; messages/tools/stream_options rules)
  │     ├─ search guards                index.ts:57-68  native→400, auto+stream→400, auto w/o Firecrawl key→503
  │     └─ routeChat(env, input, clientSignal, requestId, {routerKeyId, waitUntil})   src/router.ts:112-276
  │
  ├─ POST /v1/messages                bounded JSON → Messages input → routeChat with Messages output
  ├─ POST /v1/messages/count_tokens   local character-based estimate; no provider request
  ├─ POST /v1/responses               bounded JSON → Responses input → routeChat with Responses output
  ├─ GET  /v1/models                  listModels (combo bounds and capabilities from known target metadata)
  ├─ POST /v1/webfetch                  src/index.ts:81-96 → webfetchSchema → firecrawlFetch  src/firecrawl.ts:224-264
  ├─ POST /mcp/                         src/mcp.ts:130-187 own Bearer check (same findRouterKey), JSON-RPC tools
  └─ /admin/*                           protectAdmin (Basic)  src/admin/access.ts:39-71 → src/admin/routes.ts

routeChat (src/router.ts)
  1. Target resolution (first hit wins):
       a. findTargets(db, model)              src/storage.ts:51-60   exact combo alias in `models`+`model_routes`
       b. findPrefixedTargets(db, model)      src/catalog.ts:297-341 "<provider>/<upstreamModel>", provider must be
                                                                             a registered adapter; gated by provider_models
       c. findAutoTargets(env, model)         src/catalog.ts:307-346 "auto" → top model per account; otherwise any
                                                                             catalog id (or suffix) across accounts (≤8 targets)
     No rows for an existing-but-disabled model → 404 model_not_found; model exists, zero enabled routes → 503 no_provider.
  2. Filter using cached catalog metadata: known tool/vision support and the estimated
     prompt must fit. If an output limit is needed, reserve 256 tokens and skip targets
     with no room left. Unknown metadata passes. No match → 400 no_capable_target.
  3. Read at most one batched health snapshot for the candidates, reuse it in the isolate
     for 5 seconds, and treat targets as healthy if the snapshot fails. Skip active holds.
     If only soft-open targets remain, try the one with the earliest deadline.
  4. Rank by the combo strategy: priority (rendezvous hash breaks equal priorities),
     DO-backed round robin, weighted random, latency EWMA, or catalog price (free first).
  5. Resolve each target's credential (encrypted D1 or legacy secret), claim an expired
     breaker's single probe if needed, then execute. Clamp output limits separately for
     each known context window. Only Anthropic supplies a default when none was requested.
     search=auto injects server-side web_fetch/web_search tools, up to 3 rounds before a
     final provider call, and rechecks the budget as tool results accumulate.
  6. On failure, classify before fallback. 429 and transient failures update the model's
     breaker; 401/403 hold the account for 30 minutes; content-blocked and model-not-found
     hold the target for 12 seconds and 10 minutes respectively. Context overflow 400s
     prefer a remaining target with a larger known context and do not trigger cooldowns.
     Client-caused 400/413/422 stop immediately; other 4xx allow one fallback without a cooldown.
     Health writes run via waitUntil except synchronous state transitions such as probe claims.

Provider execution (src/providers/execute.ts)
  - adapter.request(call, apiKey) → {url, headers, body}; Content-Type/Accept set by execute.
  - Signals: AbortSignal.any([clientSignal, controller, (stream ? 5 min timeout : —)]);
    the start timeout (25 s by default) covers a complete JSON response or the first SSE frame.
  - fetch POST, redirect:"error". Non-2xx → log sanitized body (300 chars) and classify.
    AgentRouter can retry once against /responses on an endpoint mismatch. FreePi can
    release a session lease, but its 429 still falls back and counts against the breaker.
  - Non-stream: read application/json (≤8 MiB), normalize once, then render the client's protocol.
    Anthropic-native Messages responses keep the provider's content blocks and stop reason.
  - Stream: require text/event-stream, then normalize or relay native bytes (src/providers/sse.ts).

Streaming (src/providers/sse.ts)
  - Translated streams parse SSE once, map through existing adapters, and emit Chat,
    Messages, or Responses events. They require a provider terminal event; failures
    after commitment emit a protocol-specific error instead of a success terminal.
  - Native Messages streams preserve upstream frame bytes, model name, and signatures.
    Built-in Anthropic relays bytes directly; Anthropic-compatible accounts first inspect
    complete frames for usage, terminal events, and errors. An error before the first
    non-ping frame can fall back without forwarding the error or the prelude.
  - The router waits for the first output before committing. After that it relays
    to the same client only; no other provider is attempted on a stream failure.

Translators (src/providers/{openai,anthropic,agentrouter,freepi,antigravity}.ts, registry src/providers/index.ts)
  Every adapter implements request/completion/stream (+optional models, recover); all emit the
  OpenAI chat shape (`model` rewritten to the client-visible alias).
  - openai.ts: pass-through for openai/openrouter/opencode/fortytwo/megaseek/nvidia/numes
    (hardcoded https URLs, Bearer auth); injects stream_options.include_usage when unset.
    Stream requires finish_reason before [DONE].
  - anthropic.ts: full OpenAI↔Messages translation (system extraction, tool_use/tool_result grouping,
    cache_control passthrough, stop_reason→finish_reason map, usage synthesis incl. cache tokens).
    Stream is a state machine over message_start/content_block_*/message_delta/message_stop.
  - agentrouter.ts: codex-shaped headers; heuristic /responses (gpt-*, codex, o1/o3/o4) vs
    /chat/completions, with a learned set + recover() flip on 400 mentioning /v1/responses;
    translates Responses↔Chat both ways.
  - freepi.ts: OpenAI-compatible base + CLI-shaped headers (x-session-id per account/day,
    x-turn-id from message prefix, x-client-version, cost arm from /client-version,
    x-ad-context: none); recover() resets session lease on concurrent_session.
  - antigravity.ts: Google Cloud Code Assist v1internal envelope; per-conversation session/trajectory
    identity derived from message prefix; credential is a JSON token bundle
    {accessToken, refreshToken?, projectId?, email?} (refresh used by models(), see REVIEW).

Usage logging (src/usage.ts, src/router.ts)
  - Final rows are collected for 25 ms (up to 32 per batch) and inserted by one
    D1 statement via `ctx.waitUntil`. There is no request-path D1 telemetry write.
  - Completion and stream adapters report token counts. A passive parser observes native
    Anthropic SSE usage while forwarding the original bytes. Missing text counts are
    estimated at four characters per token and marked `estimated`.
  - Each batch looks up local prices once. `src/cost.ts` charges input, cache reads,
    cache writes and output in USD. Provider-reported charges are ignored. A missing
    rate leaves cost null. Priced rows retain a JSON snapshot of the selected rates.
  - `src/pricing.ts` refreshes LiteLLM and OpenRouter on the first fetch and when due
    on cron. A D1 lease coordinates isolates. Manual overrides have highest priority.
  - Auth checks recorded USD spend for keys with daily or monthly UTC budgets.
  - MCP also passes waitUntil to routeChat for usage and routing health writes.

Admin (src/admin/{access,routes,store,schema,contracts}.ts)
  - protectAdmin: HTTP Basic, both fields compared via SHA-256 + timingSafeEqual; 503 until
    ADMIN_PASSWORD set; non-GET/HEAD mutations additionally require same-Origin and (except DELETE)
    application/json. CSP/Referrer-Policy/nosniff/no-store headers set after next().
  - CRUD: provider accounts (+encrypted credentials), combos (model_routes batches), router keys
    (plaintext `ar_…` shown once, SHA-256 stored), per-account model selection (provider_models),
    Firecrawl keys (encrypted JSON list in gateway_settings, masked display), cooldown reset,
    FreePi device login, Antigravity OAuth (state+PKCE verifier in KV SEARCH_CACHE),
    account test. Custom compatible providers use the same accounts and routes,
    with encrypted extra headers and an editable, saved model catalog (see below).
  - GET /api/config aggregates accounts/combos/keys + full-table usage summary + recent logs +
    per-account metrics + catalog discovery (store.ts:17-110).
  - GET /api/costs returns filtered usage groups and recent charges. /api/pricing
    lists and edits rates, POST /api/pricing/sync triggers an immediate refresh, and
    PUT /api/keys/:id/budget sets or clears limits.

Catalog discovery (src/catalog.ts)
  - Per enabled account: decrypt key → adapter.models() → GET/POST with 5 s timeout →
    parse ids/meta (context length, pricing, tools/vision/reasoning flags) → KV cache
    `catalog:v2:<provider>:<account>` (1 h fresh, 7 d stale fallback), then provider_models filter.
  - Used by /v1/models, prefixed/auto resolution, and admin config. Failures fall back to stale KV.
  - Custom accounts use their saved D1 models instead of live discovery. Aliases
    resolve to the real ID before capability checks, cooldown lookup, and execution.

Firecrawl (src/firecrawl.ts)
  - Keys: encrypted store (gateway_settings) ∪ env FIRECRAWL_API_KEY (comma list); SHA-256-hashed
    KV cooldowns per key; callFirecrawlWithKeys tries keys in order (ready before cooling).
  - /v1/webfetch: URL allow-check (validatePublicUrl) → KV result cache 15 min → POST api.firecrawl.dev/v1/scrape.
  - search=auto server-side tools web_fetch/web_search run through the same helpers (24k char cap on fetch).

## Bindings (wrangler.toml + code)

| Binding | Kind | Declared | Used by |
|---|---|---|---|
| `DB` | D1 `anyrouter` | wrangler.toml [[d1_databases]] | Auth (storage.ts), combos/accounts/keys/credentials/settings reads+writes (storage.ts, catalog.ts, admin/store.ts, admin/routes.ts, firecrawl.ts:73), usage_logs insert/update (usage.ts), MCP list_providers (mcp.ts:116) |
| `SEARCH_CACHE` | KV | wrangler.toml [[kv_namespaces]] ("Reserved for the web search phase" — comment stale) | Catalog cache + invalidation (catalog.ts:124-183, admin/routes.ts:458), Antigravity OAuth state/verifier (admin/routes.ts:246-272), Firecrawl result cache + per-key cooldowns (firecrawl.ts:180-293), rate-limit counters + admin lockout (src/rate-limit.ts) |
| `ACCOUNT_COOLDOWN` | Durable Object `AccountCooldown` (SQLite, `new_sqlite_classes`) | wrangler.toml [[durable_objects.bindings]] + [[migrations]] v1 | Shared routing coordinator: account/model breaker, TTFB samples, account reauth, combo round-robin counters, and admin status/reset (`src/account-cooldown.ts`, `src/routing-health.ts`) |
| `ADMIN_ASSETS` | Workers Assets (Fetcher) | wrangler.toml [assets] ./admin/dist, run_worker_first | Admin SPA: `/` and `/assets/*.<js\|css>` proxied through the worker (admin/routes.ts:58-63) so Basic auth always runs first |
| `ADMIN_USERNAME` | var (`admin`) | wrangler.toml [vars] | access.ts:44 (fallback `"admin"`) |
| `PROVIDER_API_KEYS` | secret (required) | wrangler.toml [secrets] | Legacy JSON map secret_ref→key; readProviderKeys (storage.ts:63-73) parsed per request in router.ts:160, catalog.ts:213/315, admin/store.ts:67, admin/routes.ts:367/527 |
| `ADMIN_CREDENTIALS_KEY` | secret (required) | wrangler.toml [secrets] | AES-256-GCM master key (base64, 32 B) for provider_credentials + gateway_settings: credentials.ts:22-46; admin writes (routes.ts:45-51), router/catalog/firecrawl decrypts |
| `ADMIN_PASSWORD` | secret (required) | wrangler.toml [secrets] | Basic-auth expected password (access.ts:40); unset → admin 503 |
| `FIRECRAWL_API_KEY` | secret (optional, NOT in wrangler.toml) | — | Comma-separated fallback Firecrawl keys (firecrawl.ts:10,120-124) |
| `ANTIGRAVITY_CLIENT_SECRET` | secret (optional, NOT in wrangler.toml required list) | — | Read only from env bindings via `resolveAntigravityClientSecret(env)` (antigravity-oauth.ts), threaded from admin login (admin/routes.ts) and provider `models()` call sites (catalog.ts, admin/routes.ts); missing secret fails login clearly and logs on refresh. RATE_LIMIT_RPM var (wrangler.toml [vars], default 300) tunes the per-router-key limit in src/rate-limit.ts. |
| (none) | — | `compatibility_flags=["fetch_redirect_error"]`, observability logs+traces on | Redirects on provider fetch become errors (execute.ts uses redirect:"error") |

Core D1 tables include provider_accounts (including custom_config), models, model_routes,
router_keys, usage_logs, provider_credentials, gateway_settings, provider_models, model_pricing and pricing_sync.
Indexes: model_routes_account(account_id), usage_logs_time(created_at DESC),
usage_logs_key_time(router_key_id, created_at DESC), usage_logs_account(account_id);
PKs double as lookup indexes for router_keys.key_hash (UNIQUE), provider_models
(account_id, model_id), and the route join (model_routes PK starts with model_id).

## Custom provider accounts

In **Providers → Add provider**, choose **OpenAI-compatible** or **Anthropic-compatible**.
Enter the public HTTPS URL before `/chat/completions` (typically ending in `/v1`)
for OpenAI, or before `/v1/messages` (without `/v1`) for Anthropic. Discovery uses
`/v1/models` beneath the base path, without appending `/v1` again if present.
Only configure endpoints you trust: the router sends the account credential to that endpoint.
The URL guard checks literal addresses and the current request origin; it does not pin DNS
or identify other hostnames serving this Worker.

| Admin API | Behavior |
|---|---|
| `POST /admin/api/accounts` | Create with `name`, `type`, `base_url`, and `apiKey`; optional `enabled`, `auth_style`, `anthropic_version`, `extra_headers`, `request_timeout_ms`, `models`, and `models_source`. |
| `GET`, `PATCH`, `DELETE /admin/api/accounts/:id` | Read, update, or delete. The type is fixed. Omit `apiKey` and `extra_headers` to keep them; `{}` clears headers. Neither secret is returned. |
| `POST /admin/api/accounts/fetch-models` | Preview model IDs and known capabilities. Send `type`, `base_url`, and the connection settings; `accountId` lets you reuse an existing account's credentials. This does not save changes. |
| `POST /admin/api/accounts/:id/test` | Send `hi` to the first saved model with `max_tokens: 16`; retry once with `max_completion_tokens: 16` if the upstream requires it. Return status, latency, a sanitized upstream error on failure, and the sanitized JSON bodies in `details.requestBodies` (no headers). |

`models` contains `{id, alias?, context_length?, supports_tools?, supports_vision?, supports_reasoning?}`.
Leave unknown limits or capabilities unset. Save an imported list with `models_source: "fetch"`;
it stays editable and automatic refreshes do not overwrite it. Clients can use a combo,
`openai-compatible/<alias-or-id>`, or `anthropic-compatible/<alias-or-id>`.
Add an account per additional API key to use separate credentials and cooldowns.

## Local harness (Stage 3, no wrangler)

Root-level files (kept out of `src/` so the Worker build/typecheck is untouched):

- `local.ts` — Node bindings: D1 over `node:sqlite` (real migrations applied),
  KV over a `Map` with TTL, Durable Objects as plain instances of the real
  `AccountCooldown` class (per-name SQLite storage), test env + seed data,
  `localFetch()` dispatching through the real Hono app.
- `cloudflare-stub.ts` — minimal `cloudflare:workers` shim (base `DurableObject`
  class) so the bundle runs under Node via esbuild alias.
- `mock-provider.ts` — fetch-level mock of all upstream provider URLs with
  normal / SSE / 429 / 500 / slow / dropped modes (+ per-provider plans, call log).
- `test-local.ts` — scenario runner covering auth, JSON/SSE translation, routing
  strategies and capabilities, breaker transitions and fallback, validation, admin, and secrecy.

Run from the repository root (build `admin/dist` first if it is missing):

```bash
(
  set -e
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/anyrouter-routing.XXXXXX")
  trap 'rm -f "$scratch/test-local.mjs"; rmdir "$scratch"' EXIT
  ./node_modules/.bin/esbuild test-local.ts --bundle --platform=node --format=esm \
    --alias:cloudflare:workers=./cloudflare-stub.ts --alias:cloudflare:sockets=./cloudflare-sockets-stub.ts --outfile="$scratch/test-local.mjs"
  node "$scratch/test-local.mjs"
)
```

The harness exercises routing against SQLite and mock upstreams; it does not
measure Workers Free quotas. `local.ts` polyfills `crypto.subtle.timingSafeEqual`
so the auth checks behave like the Worker.
