# Anyrouter backend architecture

Cloudflare Workers + Hono gateway that exposes one OpenAI-compatible API
(`/v1/chat/completions`, `/v1/models`, `/v1/webfetch`, MCP at `/mcp`) in front of
many upstream providers, plus a Basic-auth admin dashboard (`/admin`). Written from
the code as of this review; file references are to `src/`.

## Request flow

```
client
  │
  ├─ app.use("*")                       src/index.ts:18-24   requestId (UUID), X-Request-Id, Cache-Control: no-store
  ├─ app.use("/v1/*")                   src/index.ts:26-35   Bearer ar_… router key → findRouterKey (D1) → routerKeyId
  │     └─ findRouterKey                src/storage.ts:19-26 regex ^Bearer +(ar_[0-9a-f]{64})$, SHA-256(token),
  │                                        SELECT id FROM router_keys WHERE key_hash=? AND not revoked/expired
  ├─ POST /v1/chat/completions          src/index.ts:38-79
  │     ├─ readJson (1 MiB cap)         src/api/json.ts:3-27 streaming byte counter, fatal UTF-8, JSON.parse
  │     ├─ chatSchema.safeParse         src/api/chat-schema.ts:40-79 (Zod; messages/tools/stream_options rules)
  │     ├─ search guards                index.ts:57-68  native→400, auto+stream→400, auto w/o Firecrawl key→503
  │     └─ routeChat(env, input, clientSignal, requestId, {routerKeyId, waitUntil})   src/router.ts:112-276
  │
  ├─ GET  /v1/models                    src/index.ts:36 → listModels  src/storage.ts:28-49 (combos + catalog discovery)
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
  2. Cache-affinity ordering: orderTargetsByCacheAffinity (router.ts:48-59) — Rendezvous/HRW hashing of
     SHA-256(JSON{model, tools, system+developer msgs, first non-system turn}) × (account_id, upstream_model).
     Multi-turn conversations stay on one account (upstream prompt cache); combo priority order is NOT used
     when >1 target (priority only breaks hash ties).
  3. Per target, in order:
       a. Resolve credential: D1 provider_credentials (AES-GCM decrypt, ADMIN_CREDENTIALS_KEY, AAD=account id)
          src/credentials.ts:37-46, else legacy PROVIDER_API_KEYS JSON map by secret_ref (router.ts:172-184).
          Decrypt failure / missing key → log + skip target (not counted as "attempted").
       b. Cooldown gate: env.ACCOUNT_COOLDOWN.getByName(account_id).getCooldown()  (router.ts:185-196,
          src/account-cooldown.ts:16-20). Active → record status, skip. DO read error → log + skip target.
       c. executeProvider(adapter, call, apiKey, signal, onFailure, onStreamUsage)  src/providers/execute.ts:16-87
       d. search=auto (non-stream only): runSearchLoop (router.ts:62-100) — injects web_fetch/web_search tools,
          up to 3 rounds running Firecrawl tools server-side, then a final provider call.
       e. Success → Response returned as-is; usage recorded (below).
       f. UpstreamError → recordFailure (router.ts:198-215): sets DO cooldown (see Reliability) then next target.
  4. Exhaustion classification (router.ts:262-276): all-429→429 rate_limit_exceeded; nothing attempted→503
     no_provider; all-400/413/422→400 provider_rejected_request; all-504→504 upstream_timeout; else 502
     upstream_unavailable. Retry-After from earliest cooldown expiry when known.

Provider execution (src/providers/execute.ts)
  - adapter.request(call, apiKey) → {url, headers, body}; Content-Type/Accept set by execute.
  - Signals: AbortSignal.any([clientSignal, controller, (stream ? 5 min timeout : —)]);
    extra 25 s start timer cleared once the response + first stream packet are in hand.
  - fetch POST, redirect:"error". Non-2xx → log sanitized body (300 chars), adapter.recover() may retry
    exactly once with a rebuilt request (FreePi session reset; AgentRouter /responses learning),
    else throw UpstreamError(status, Retry-After).
  - Non-stream: require application/json, readJson ≤8 MiB, adapter.completion(body, call) → Response.json.
  - Stream: require text/event-stream → normalizeStream (src/providers/sse.ts).

Streaming normalisation (src/providers/sse.ts:10-82)
  - Upstream body → TextDecoderStream(fatal) → EventSourceParserStream (1 MiB max event buffer).
  - First packet is awaited BEFORE the Response is returned, so a failure before any byte is emitted can
    still fall back to the next target in routeChat. After that, failures cannot switch providers.
  - Each adapter EventMapper ({data,event} → {chunks[], done?}) emits OpenAI-shaped `data:` frames;
    done emits `data: [DONE]`. EOF/error before done → enqueue an errorBody(stream_incomplete) frame,
    close without [DONE], and notifyFailure (cooldown) unless the client disconnected.
  - Usage: last chunk carrying top-level `usage` is captured; on done, onUsage(lastUsage) fires the
    usage-log UPDATE (routeChat).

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

Usage logging (src/usage.ts, src/router.ts:118-145)
  - writeUsageLog: INSERT OR IGNORE into usage_logs by request_id (status, model, provider/account,
    latency, streamed, token/cost when known). Fire-and-forget via executionCtx.waitUntil
    (index.ts:70-72); failures swallowed silently.
  - Non-stream: metrics extracted once from adapter output usage (router.ts:236-245, response.clone().json()).
  - Stream: initial row written at first-packet time with null metrics; updateUsageMetrics fills
    prompt/completion/cached/cost + final latency when the stream completes.
  - extractUsageMetrics (usage.ts:28-49): prompt/completion/cached tokens; cost from
    buyer_cost_micro/cost if present, else regex-heuristic per-model rates (usage.ts:51-74).
  - MCP path calls routeChat without waitUntil (src/mcp.ts:85) → the write is a floating promise.

Admin (src/admin/{access,routes,store,schema,contracts}.ts)
  - protectAdmin: HTTP Basic, both fields compared via SHA-256 + timingSafeEqual; 503 until
    ADMIN_PASSWORD set; non-GET/HEAD mutations additionally require same-Origin and (except DELETE)
    application/json. CSP/Referrer-Policy/nosniff/no-store headers set after next().
  - CRUD: provider accounts (+encrypted credentials), combos (model_routes batches), router keys
    (plaintext `ar_…` shown once, SHA-256 stored), per-account model selection (provider_models),
    Firecrawl keys (encrypted JSON list in gateway_settings, masked display), cooldown reset,
    FreePi device login, Antigravity OAuth (state+PKCE verifier in KV SEARCH_CACHE), account test.
  - GET /api/config aggregates accounts/combos/keys + full-table usage summary + recent logs +
    per-account metrics + catalog discovery (store.ts:17-110).

Catalog discovery (src/catalog.ts)
  - Per enabled account: decrypt key → adapter.models() → GET/POST with 5 s timeout →
    parse ids/meta (context length, pricing, tools/vision flags) → KV cache
    `catalog:v2:<provider>:<account>` (1 h fresh, 7 d stale fallback), then provider_models filter.
  - Used by /v1/models, prefixed/auto resolution, and admin config. Failures fall back to stale KV.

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
| `ACCOUNT_COOLDOWN` | Durable Object `AccountCooldown` (SQLite, `new_sqlite_classes`) | wrangler.toml [[durable_objects.bindings]] + [[migrations]] v1 | Per-account cooldown row: getCooldown/extendCooldown (router.ts:185-210), admin list/reset (admin/store.ts:58-64, admin/routes.ts:348-354); class in src/account-cooldown.ts |
| `ADMIN_ASSETS` | Workers Assets (Fetcher) | wrangler.toml [assets] ./admin/dist, run_worker_first | Admin SPA: `/` and `/assets/*.<js\|css>` proxied through the worker (admin/routes.ts:58-63) so Basic auth always runs first |
| `ADMIN_USERNAME` | var (`admin`) | wrangler.toml [vars] | access.ts:44 (fallback `"admin"`) |
| `PROVIDER_API_KEYS` | secret (required) | wrangler.toml [secrets] | Legacy JSON map secret_ref→key; readProviderKeys (storage.ts:63-73) parsed per request in router.ts:160, catalog.ts:213/315, admin/store.ts:67, admin/routes.ts:367/527 |
| `ADMIN_CREDENTIALS_KEY` | secret (required) | wrangler.toml [secrets] | AES-256-GCM master key (base64, 32 B) for provider_credentials + gateway_settings: credentials.ts:22-46; admin writes (routes.ts:45-51), router/catalog/firecrawl decrypts |
| `ADMIN_PASSWORD` | secret (required) | wrangler.toml [secrets] | Basic-auth expected password (access.ts:40); unset → admin 503 |
| `FIRECRAWL_API_KEY` | secret (optional, NOT in wrangler.toml) | — | Comma-separated fallback Firecrawl keys (firecrawl.ts:10,120-124) |
| `ANTIGRAVITY_CLIENT_SECRET` | secret (optional, NOT in wrangler.toml required list) | — | Read only from env bindings via `resolveAntigravityClientSecret(env)` (antigravity-oauth.ts), threaded from admin login (admin/routes.ts) and provider `models()` call sites (catalog.ts, admin/routes.ts); missing secret fails login clearly and logs on refresh. RATE_LIMIT_RPM var (wrangler.toml [vars], default 300) tunes the per-router-key limit in src/rate-limit.ts. |
| (none) | — | `compatibility_flags=["fetch_redirect_error"]`, observability logs+traces on | Redirects on provider fetch become errors (execute.ts uses redirect:"error") |

D1 schema (migrations 0001–0012): provider_accounts, models, model_routes,
router_keys, usage_logs, provider_credentials, gateway_settings, provider_models.
Indexes: model_routes_account(account_id), usage_logs_time(created_at DESC),
usage_logs_key_time(router_key_id, created_at DESC), usage_logs_account(account_id);
PKs double as lookup indexes for router_keys.key_hash (UNIQUE), provider_models
(account_id, model_id), and the route join (model_routes PK starts with model_id).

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
- `test-local.ts` — scenario runner (auth, normal, SSE OpenAI+Anthropic, 429
  fallback+cooldown, 500, slow-abort, dropped stream, validation, admin, secrecy).

Run (esbuild is already in node_modules via Vite):

```bash
./node_modules/.bin/esbuild test-local.ts --bundle --platform=node --format=esm \
  --alias:cloudflare:workers=./cloudflare-stub.ts --outfile=./.local-test.mjs \
  && node ./.local-test.mjs; rm -f ./.local-test.mjs   # /tmp not writable on Termux
```

Result at time of writing: **13/13 scenarios pass** (incl. two deliberate
"known issue" assertions documenting current behaviour). `local.ts` also
polyfills `crypto.subtle.timingSafeEqual` (present in Workers, absent in
Node webcrypto) so admin Basic-auth behaviour matches production.
