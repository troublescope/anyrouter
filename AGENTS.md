# AnyRouter — Agent Guide

OpenAI-compatible AI gateway on **Cloudflare Workers + Hono + TypeScript**, with a
**Svelte 5 + Vite** admin SPA. It routes one client-visible model alias ("combo")
to one or more upstream provider accounts, with fallback, circuit breakers, and
protocol translation (OpenAI Chat, OpenAI Responses, Anthropic Messages,
Gemini generateContent), embeddings/images passthrough, and per-account
proxy egress with userspace TLS (src/net/).
`docs/ARCHITECTURE.md` is the detailed design doc; this file is the operational
summary. **Code wins over docs** when they disagree.

Node `>=22.12` required (`package.json` engines). No CI, no lint, no formatter
configured — do not invent commands for them. `TODO.md` is the live backlog.

## Commands

| Command | What it does | Notes |
|---|---|---|
| `npm run typecheck` | `tsc --noEmit` for worker **and** `tsc -p admin/tsconfig.json --noEmit` | Verified passing. This is the fastest sanity check. |
| `npm run admin:build` | `vite build admin --base /admin/` → `admin/dist/` | Required before `dev`/`build`/`deploy`/`test`. `admin/dist` is gitignored. Verified passing. |
| `npm run dev` | builds admin, then `wrangler dev` | Needs `.dev.vars` + local D1 migrations (below). |
| `npm test` | builds admin, then `vitest run` | Uses `@cloudflare/vitest-plugin`/Miniflare/workerd. Cannot run on Android/Termux (`Unsupported platform: android arm64`) or Windows (`No such compatibility flag: fetch_redirect_error`). Use Linux/macOS/CI, `vitest.unit.config.ts` for pure unit files, or the no-Wrangler harness below. |
| `npm run build` | builds admin, then `wrangler deploy --dry-run --outdir dist` | Uploads nothing. |
| `npm run deploy` | builds admin, then `wrangler deploy` | See Deploy section. |
| `npm run types` | `wrangler types --strict-vars false` → regenerates committed `worker-configuration.d.ts` | Run after **any binding/var/secret change in `wrangler.toml`**. The generated file is ~650 KB and committed. |
| `npm run key:generate` | `node scripts/generate-key.mjs` | Prints an `ar_…` router key + the SQL `INSERT` for its SHA-256 hash. D1 stores only the hash. |

Local one-time setup (from `README.md`):

```sh
npm ci
cp .dev.vars.example .dev.vars   # fill secrets; keep mode 0600; never commit
npx wrangler d1 migrations apply DB --local
npx wrangler d1 execute DB --local --file examples/seed.sql   # optional example data
npm run key:generate           # run the printed INSERT locally
```

### No-Wrangler harness (works on Windows)

`test-local.ts` + `local.ts` + `mock-provider.ts` + `cloudflare-stub.ts` run the
**real** Hono app under Node: D1 over `node:sqlite` with real migrations applied,
KV over a `Map`, Durable Objects as plain instances of the real `AccountCooldown`
class, and fetch-level mocked upstreams. 47 scenarios (auth, translation,
routing strategies, breaker/fallback, admin, secrecy, redaction, rate limit).
These files live at the repo root, deliberately outside `src/`, so the Worker
build/typecheck never sees them. `admin/dist` must exist first.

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

Windows gotcha (verified): the `node_modules/.bin/esbuild` shim needs `sh` in
PATH. Equivalent that works: `node node_modules/esbuild/bin/esbuild <same args>`.
Clean up the bundle file afterwards; it is not gitignored by name.

Pure-logic suites (`model-caps`, `token-saver`) need no workerd — run them in the
Node pool, which works on Termux/Android:

```sh
npx vitest run test/model-caps.test.ts --config vitest.unit.config.ts
```

## Architecture map

```
src/index.ts            Hono app: request-id, CORS, /v1 auth+rate-limit middleware,
                        all /v1/* routes, mounts /mcp and /admin. Exports AccountCooldown DO.
src/router.ts           Core: target resolution order, capability/context filtering,
                        combo ranking, credential resolution, execute, failure
                        classification + fallback, usage enqueue. The heart of the gateway.
src/storage.ts          D1 reads: findRouterKey (Bearer/x-api-key), findTargets (combo
                        routes, LIMIT 8), listModels, readProviderKeys (legacy secrets).
src/catalog.ts          Provider model discovery: adapter.models() -> parse ids/meta
                        (context length, pricing, tools/vision/reasoning) -> KV cache
                        catalog:v2:<provider>:<account> (1h fresh, 7d stale fallback);
                        prefixed/auto model resolution ("openai/gpt-…", "auto").
src/account-cooldown.ts Durable Object (SQLite): breaker state, reauth holds, TTFB
                        samples, round-robin turns. ONE shared instance: ROUTING_OBJECT.
src/routing-health.ts   Client for the DO: batched snapshot cached 5s per isolate
                        (WeakMap keyed by binding), probe claims, outcome reports.
src/credentials.ts      AES-256-GCM encrypt/decrypt of provider credentials (AAD binds
                        account id), SHA-256 router-key hashing, key generation.
src/usage.ts            Deferred batched usage_logs inserts (25ms / 32 rows) via waitUntil;
                        cost estimation from catalog prices or name heuristics.
src/redact.ts           Single redaction helper for anything upstream-derived that is
                        logged or returned. Use it; never log raw upstream bodies.
src/rate-limit.ts       KV fixed-window per-router-key limit (RATE_LIMIT_RPM, default
                        300) + admin Basic-auth lockout (5 failures -> 429).
src/firecrawl.ts        /v1/webfetch + server-side search tools; multi-key with KV cooldowns.
src/model-caps.ts       Static LiteLLM capability table + catalog keep/discard filters
                        (BLOCK_PROVIDERS/BLOCK_PATTERNS/KEEP_EMBEDDINGS/ONLY_FREE) and
                        tier/kind classification used by /v1/models.
src/token-saver.ts      Default-ON tool-result compression for Chat/Messages/Responses;
                        settings in gateway_settings, per-request opt-out header.
src/large-request.ts    Per-isolate admission slots for POSTs >=256 KiB (LARGE_REQ_SLOTS).
src/mcp.ts              Stateless MCP JSON-RPC at POST /mcp (own Bearer check, same keys).
src/antigravity-oauth.ts Antigravity OAuth (PKCE; verifier/state in KV SEARCH_CACHE).
src/api/                chat-schema (Zod), messages-input/output, responses, gemini-input/
                        output (translators to the internal ChatRequest), errors (OpenAI
                        vs Anthropic shapes), json (bounded readers), hop (loop guard),
                        chat-output.
src/providers/          Adapters + execute.ts (fetch/timeouts/SSE plumbing) + sse.ts.
src/net/                Proxy egress stack ported from Floway: duplex/SocketDial
                        contracts, userspace TLS (workerd startTls cannot wrap
                        post-handshake sockets), HTTP/1.1-over-stream, CF dialer
                        (cloudflare:sockets) + Node dialer for the harness, and
                        HTTP CONNECT / SOCKS5 / trojan dialers. Configured per
                        account via the dashboard Proxy URL field (encrypted
                        in provider_accounts.proxy_url, migration 0018),
                        falling back to the PROVIDER_PROXIES secret
                        (secret_ref → proxy URL) or DEFAULT_PROXY_URL;
                        executeProvider takes a
                        transport and falls back to direct fetch when a dial
                        fails before any bytes are sent. src/passthrough.ts
                        relays embeddings/images through the same transports.
src/admin/              access.ts (Basic auth), routes.ts (CRUD API, ~750 lines),
                        store.ts (GET /api/config aggregate), schema.ts (Zod),
                        contracts.ts (types shared with the SPA).
admin/src/              Svelte 5 SPA: App.svelte + one component per page/modal,
                        api.ts (typed fetch wrapper), cache.ts, auto-combo*.ts.
                        `admin/src/paraglide/` is generated at build time by the
                        inlang/paraglide Vite plugin from `messages/` + `project.inlang`
                        (gitignored) — edit translations, never that output.
migrations/             D1 schema 0001-0018 (0016 does not exist — do not
                        renumber). 0011 made provider_accounts.provider
                        free-form text — new built-in providers need NO migration.
test/                   Vitest (Cloudflare pool): gateway, admin, custom-providers,
                        freepi, rate-limit, redact, model-caps, token-saver,
                        credential-cache, ported-features (proxy config, key
                        scope, Gemini translation).
skills/, src/skills/    Agent skill docs; webfetch skill is also served at
                        GET /skills/anyrouter-webfetch/SKILL.md.
```

Bindings (`wrangler.toml`): D1 `DB`; KV `SEARCH_CACHE` (catalog cache, Firecrawl
cache/cooldowns, rate-limit counters, admin lockout, Antigravity OAuth state);
Durable Object `ACCOUNT_COOLDOWN` (SQLite class, migration tag `v1`);
Workers Assets `ADMIN_ASSETS` serving `./admin/dist` with `run_worker_first` so
Basic auth always runs before static files. Required secrets:
`PROVIDER_API_KEYS`, `ADMIN_CREDENTIALS_KEY`, `ADMIN_PASSWORD`. Optional:
`ANTIGRAVITY_CLIENT_SECRET`, `FIRECRAWL_API_KEY` (comma list),
`PROVIDER_PROXIES` (JSON map secret_ref → proxy URL). Vars:
`ADMIN_USERNAME` (default `admin`), `RATE_LIMIT_RPM`, `CORS_ALLOWED_ORIGINS`,
`SSE_KEEP_ALIVE_MS`, `LARGE_REQ_SLOTS`, `DEFAULT_PROXY_URL`, catalog filters
`BLOCK_PROVIDERS`, `BLOCK_PATTERNS`, `KEEP_EMBEDDINGS`, `ONLY_FREE`.
Cron `*/5 * * * *` (`scheduledCatalogRefresh` in `src/index.ts`) refreshes one
rotated provider account's catalog per tick — no manual catalog polling needed.

## How a chat request flows

1. `src/index.ts`: `X-Request-Id` + `no-store` on everything; CORS on `/v1/*`
   and `/v1beta/*`; hop guard; router-key auth (`findRouterKey`: `ar_[0-9a-f]{64}`, SHA-256 lookup,
   revoked/expired rejected; if both `Authorization` and `x-api-key` are present
   they must match, constant-time); per-key fixed-window rate limit → 429;
   large-POST admission slots (`src/large-request.ts`, 503 `server_busy`).
2. Body via `readJson` (1 MiB cap, fatal UTF-8) → Zod `chatSchema.safeParse`.
   `search=native` → 400; `search=auto`+stream → 400; `search=auto` without a
   Firecrawl key → 503.
3. `routeChat` resolves targets, first hit wins:
   a. exact combo alias in D1 (`models` + `model_routes`, enabled only);
   b. `<provider>/<upstreamModel>` prefixed id, gated by `provider_models`;
   c. `auto` or bare catalog id across accounts (≤8 targets, top model per account).
   Existing-but-disabled model → 404 `model_not_found`; enabled with zero enabled
   routes → 503 `no_provider`.
4. Capability/context filter from cached catalog metadata: known-absent
   tools/vision or prompt (chars/4 estimate) + 256-token safety margin over the
   context window → target skipped. **Unknown metadata passes.** No match → 400
   `no_capable_target`. Output limits are clamped per-target to the known window;
   only Anthropic gets a default when the client sent none.
5. One batched DO health snapshot (cached 5s in-isolate; snapshot failure =
   treat targets healthy, never cache the failure). Active holds skipped; if
   only soft-open targets remain, probe the soonest to reopen.
6. Rank by combo strategy: `priority` (default; rendezvous hashing only breaks
   equal priorities, keyed on model+system+first-turn+tools), `round_robin`
   (DO counter), `weighted` (exponential race draws), `fastest` (TTFB EWMA;
   unsampled/stale targets get explored), `cheapest` (free/catalog price first).
7. Per target: resolve credential (encrypted D1 credential first, else legacy
   `PROVIDER_API_KEYS` by `secret_ref`; no credential = skip target), claim a
   half-open probe if needed, execute via `executeProvider`.
8. Failure classification drives fallback: transient (429/5xx/timeout) counts
   toward the per-(account, model) breaker — 2 failures or one 429 opens it,
   backoff from 10s doubling, cap 10min, longer `Retry-After` wins; 401/403 →
   account reauth hold 30min; content-blocked → 12s target hold;
   model-not-found → 10min target hold; context-overflow 400 → prefer a larger-
   context target, no cooldown; client 400/413/422 returned immediately, no
   fallback; other 4xx allows exactly one fallback without cooldown. Health
   writes go through `waitUntil` except synchronous transitions (probe claims).

`POST /v1/messages` and `POST /v1/responses` are translated to the internal
`ChatRequest` and re-rendered via `messagesOutput`/`responsesOutput` — one
routing/fallback engine for all three protocols. Gemini `generateContent`
(`/v1/models/:action`, `/v1beta/*`) goes through `gemini-input`/`gemini-output`
the same way. `/v1/messages/count_tokens` and Gemini `countTokens` are local
chars/4 estimates, no provider call. Non-search tools are executed
by the client, never the gateway. `search=auto` (non-stream only) injects
server-side `web_fetch`/`web_search` Firecrawl tools, max 3 rounds.
Token Saver (`src/token-saver.ts`) runs inside `routeChat` before execution for
Chat/Messages/Responses and is **on by default** — a routing test that asserts
exact upstream tool-result text must disable it (settings row in
`gateway_settings`) or use `x-anyrouter-no-compress: 1`.

## Providers

Every adapter implements `ProviderAdapter` (`src/providers/types.ts`):
`request(call, apiKey)`, `completion(body, call)`, `stream(call)` (an SSE
`EventMapper`), plus optional `models()`, `recover()`, `nativeMessages()`,
`inspectNativeStream()`. All emit the OpenAI chat shape with `model` rewritten
to the client-visible alias. Execution plumbing (timeouts, redirect-error,
body caps, redaction, retry-on-recover) lives in `execute.ts`/`sse.ts` — do
not reimplement fetch logic in adapters.

**Adding a built-in provider:** implement the adapter, register it in
`src/providers/index.ts` `adapters`. Accounts, combos, catalog discovery, and
the admin UI (via `/api/config` `providers`) pick it up with no DB migration
(provider column is free-form text since 0011). Several existing providers are
thin pass-through instances of `openai.ts` with different hardcoded HTTPS URLs.

**Custom providers** (`openai-compatible` / `anthropic-compatible`) are
per-account, not registry entries: settings live in `provider_accounts.custom_config`
JSON (base URL, auth style, extra headers encrypted under `<accountId>:headers`,
saved model list with optional alias/context/capabilities). `src/providers/custom.ts`
wraps the built-in openai/anthropic adapters. Base URL rules are strict:
public HTTPS, no credentials/query/fragment, private/loopback/link-local IPs
and this Worker's own origin rejected. OpenAI-compatible base is *before*
`/chat/completions` (typically `…/v1`); Anthropic-compatible is *before*
`/v1/messages` (no `/v1`). A saved custom model list (`models_source:"fetch"`)
is user-editable and is **not** overwritten by live discovery; aliases resolve
to the real id before capability checks, cooldowns, and execution.

Notable adapters: `anthropic.ts` full bidirectional translation + native
Messages passthrough (bytes, block signatures preserved); `agentrouter.ts`
heuristic `/responses` vs `/chat/completions` with a learned set flipped by
`recover()`; `freepi.ts` CLI-shaped headers, per-account/day session id,
`recover()` releases the session lease on concurrency errors but the 429 still
counts; `antigravity.ts` Cloud Code Assist envelope, credential is a JSON
token bundle `{accessToken, refreshToken?, projectId?, email?}`.

### Streaming invariants (easy to break, covered by tests)

- Router waits for the **first output frame** before committing; before that,
  fallback to the next target is allowed. After commit, **never** switch
  provider — failures emit a protocol-specific error frame, no `[DONE]`.
- Translated streams must reach a provider terminal event; hitting EOF without
  one is `stream_incomplete`, not success.
- Native Anthropic Messages streams relay upstream bytes verbatim (built-in
  relays directly; Anthropic-compatible inspects complete frames first, and a
  pre-first-content error can still fall back without leaking the prelude).
- Keep-alive comments (`: keep-alive`, `SSE_KEEP_ALIVE_MS`, default 15s) only
  after the first real frame, only between complete frames.
- Start timeout 25s (per-adapter `requestTimeoutMs` overrides; covers full JSON
  response or first SSE frame); stream cap 5min/target; upstream JSON cap 8 MiB.

## Conventions

- TypeScript ESM, `strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`
  (use `import type` for types). Module imports omit extensions (`./router`).
- Naming: `kebab-case.ts` files; `camelCase` functions/vars; DB columns and
  D1 row fields `snake_case`; types `PascalCase`; Zod schemas camelCase ending
  in `Schema`; React-style `*Page.svelte`/`*Modal.svelte` components in admin.
- Validation is Zod everywhere (`safeParse`, first issue returned). Read request
  bodies through the bounded readers in `src/api/json.ts` — never
  `await request.json()` unbounded. Gateway cap 1 MiB, admin mutations 16 KiB
  (256 KiB only for model-list saves), upstream errors 64 KiB.
- Errors: `errorResponse(status, code, message, {param, headers})` for OpenAI
  shapes; `errorForPath(path)` picks the Anthropic shape for `/v1/messages*`.
  Match this pattern for new endpoints instead of hand-rolling bodies.
- Internal canonical request is `ChatRequest` (OpenAI chat shape). New protocol
  support = write an input translator + output renderer, reuse `routeChat`.
- Shared cross-layer types live in `src/admin/contracts.ts` and are imported by
  the SPA — keep them framework-free.
- Svelte files import paraglide as `import * as m`. Never bind a local `m`
  (loop var, prop) in a Svelte component — it silently shadows the messages.
- Loops prevented by `x-anyrouter-hop` (max 3): Anyrouter-to-Anyrouter calls
  must use `routedProviderHeaders` (adds the header for `isRouter` adapters,
  throws 508 on same-origin). Custom-provider URLs pointing at this Worker are
  also rejected (508).
- Secrets: provider keys, router keys, and Firecrawl keys are **never returned
  by the admin API** (masked/omitted) and never logged unredacted. Router keys
  shown once at creation; only SHA-256 stored. New admin fields carrying
  secrets follow the same rule. `ADMIN_CREDENTIALS_KEY` rotation without
  re-encrypting makes stored credentials undecryptable — treat it as permanent.
- Logging: structured one-line JSON via `console.error/warn` with a `message`
  field; always pass upstream-derived text through `redact`/`redactUpstreamError`
  (300-char cap). Client-facing upstream errors are sanitized summaries only.
- Commits: short conventional prefixes (`feat:`, `fix(admin):`, `fix:`) in
  English, body explains *why*. README/comments mix Indonesian and English —
  match the file you are editing.

## Admin

- `protectAdmin` (`src/admin/access.ts`): HTTP Basic, username from
  `ADMIN_USERNAME`, both fields SHA-256 + `timingSafeEqual`; 503 until
  `ADMIN_PASSWORD` is set; KV lockout after repeated failures; non-GET/HEAD
  requires same-`Origin` and (except DELETE) `application/json`; sets CSP /
  `no-store` headers. The CSP contains a hardcoded `sha256-…` hash of the
  inline theme bootstrap in `admin/index.html` — **editing that inline script
  breaks the hash and the theme silently fails under CSP**; update the hash in
  `access.ts` in the same change.
- API under `/admin/api/*` (`src/admin/routes.ts`, `src/admin/store.ts`):
  accounts (+ encrypted credentials, per-account model selection, account
  test, per-account proxy URL), combos (`models.strategy` + `model_routes`
  batches), router keys (incl. per-key `allowed_models` scope, permanent delete
  of revoked keys), Firecrawl key list (encrypted JSON in `gateway_settings`,
  masked), cooldown reset, Token Saver settings
  (`GET/PUT /api/settings/token-saver`), FreePi device login, Antigravity OAuth
  start/poll, custom-provider `fetch-models` preview (saves nothing).
  `GET /api/config` aggregates everything the SPA needs in one call, including
  usage summary/logs.
- SPA (`admin/src/`): `api.ts` is the only fetch layer (`request<T>`, clears
  cache on 401); pages are `Dashboard`, `ProvidersPage`, `CombosPage`,
  `KeysPage`, `ModelsPage`, `SkillsPage`, `WebFetchPage`, `AgentSetupPage`.
  Types come from `src/admin/contracts.ts` — extend contracts first, then UI.
  UI strings are localized (English + Indonesian) via paraglide — add new
  strings to `messages/*.json`, not inline.
- The dashboard must work when the Worker is deployed behind any hostname;
  `/` and `/assets/*` are proxied through the Worker (`admin/routes.ts`)
  precisely so Basic auth runs first. Generalized for `/admin/` redirect (308).

## Testing

- Vitest suite (`test/*.test.ts`) runs against real D1 (migrations applied by
  the pool via `readD1Migrations`) and real Durable Objects via the Cloudflare
  pool; outbound `fetch` is stubbed
  with `vi.stubGlobal`. Pattern: seed accounts/combos/router-key-hash in
  `beforeEach` via `env.DB.batch`, drive the app through
  `exports.default.fetch(...)`, assert upstream request bodies from mock calls
  and breaker state via the DO `snapshot`. `vitest.config.ts` injects fake
  secrets (`test-openai`, etc.) — tests use legacy `secret_ref` credentials,
  plus encrypted-credential paths in admin/custom-provider tests.
- The no-Wrangler harness (`test-local.ts`, 68 scenarios) covers the same
  ground under plain Node and is the practical suite on Termux/Android and
  Windows. When you change routing, streaming, or admin behavior, add/adjust
  scenarios in **both** places if the behavior is represented in both (they
  overlap heavily).
- `npm run typecheck` must pass before finishing any change; run
  `npm run admin:build` after admin changes (tests import the built dist for
  asset-serving assertions).

## Gotchas

- **`npm test` builds the admin first** (`"test": "npm run admin:build && vitest run"`);
  a Svelte build failure therefore looks like a test failure.
- `search` param: `off`/absent = normal; `auto` = Firecrawl server tools,
  non-stream only; `native` = always 400 today. `stream_options` requires
  `stream:true` (Zod refine). `max_completion_tokens` wins over `max_tokens`
  (transform deletes the latter) — preserve this in schema changes.
- Responses API is stateless: `store` ignored, history via `input`;
  `previous_response_id` is rejected rather than honored.
- Anthropic targets: router supplies a default `max_tokens` when none was
  requested (clamped to remaining context); OpenAI targets get none.
  `unsupported_max_tokens` upstream errors trigger a one-shot retry with the
  other field name inside `execute.ts`.
- Usage rows are best-effort and deferred: built-in Anthropic native streams
  record status/latency without token data (tokens stay `NULL`, not estimated,
  on that path). Unknown cost stays `NULL` except the name-heuristic estimator
  in `usage.ts` (`:free` → 0).
- Catalog cache invalidation: admin account/model mutations must invalidate KV
  (`invalidateAccountModelCache`) and routing health (`invalidateRoutingHealth`)
  or changes appear delayed (1h fresh TTL; isolate caches 5s/30s on top).
- Rate limiting is KV fixed-window (no exact limiting); admin lockout counts
  only presented-but-invalid credentials and is per client IP
  (`CF-Connecting-IP`, falls back to `"unknown"` in local harness).
- Deploy: create D1/KV resources, fill real IDs in `wrangler.toml`, apply
  migrations with `--remote`, generate secrets **outside** the repo with
  `0600` perms, first deploy with `--secrets-file`, later deploys preserve
  existing Worker secrets. Never deploy `.dev.vars`. The `[secrets] required`
  list must stay in sync with what the code reads as mandatory.
- On Termux/Android the local runtime (workerd) is unavailable, so `npm run dev`
  and `npm test` fail before running anything; the remote-only commands
  (`deploy`, `d1 … --remote`, `whoami`) work once the local workerd shim in
  `node_modules/.../workerd/lib/main.js` is patched (wiped by `npm ci`).
- `worker-configuration.d.ts` is the committed `Env` type. Reading a new
  binding/var/secret in code fails `typecheck` until `npm run types` is rerun.
- `messages/` (inlang source) is the translation source of truth; the compiled
  `admin/src/paraglide/` is gitignored and regenerated by `npm run admin:build`.
- `examples/seed.sql` is illustrative only — upstream model ids in it may not
  exist on your accounts; adjust before applying.
