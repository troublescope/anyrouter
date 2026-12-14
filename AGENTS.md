# AnyRouter — Agent Guide

OpenAI-compatible AI gateway on **Cloudflare Workers + Hono + TypeScript** with a
**Svelte 5 + Vite** admin SPA. One client-visible alias ("combo") routes to
upstream provider accounts with fallback, circuit breakers, protocol translation
(OpenAI Chat/Responses, Anthropic Messages, Gemini), embeddings/images
passthrough, and per-account proxy egress with userspace TLS (`src/net/`).
`docs/ARCHITECTURE.md` is the detailed design doc; **code wins over docs**.
Node `>=22.12`. `TODO.md` is the live backlog (its "CI" item is done —
`.github/workflows/test.yml` exists). No lint/formatter configured; do not
invent commands for them.

## Commands

| Command | Notes |
|---|---|
| `npm ci` | Installs deps. `package.json` pins `overrides.workerd` for the vitest pool — don't bump casually. |
| `npm run admin:build` | **Run first on a clean checkout.** Generates `admin/src/paraglide/` (gitignored); without it, admin imports/`typecheck:admin` fail. Required before `dev`/`build`/`deploy`/`test` (those scripts run it themselves) and before the no-Wrangler harness / direct `vitest`. `admin/dist` is gitignored. |
| `npm run typecheck` | Worker `tsc` + admin `tsc` + `node scripts/check-i18n.mjs`. Splits: `typecheck:worker`, `typecheck:admin`, `check:i18n`. See Windows caveat below. |
| `npm test` | Builds admin, then `vitest run` (Cloudflare pool/Miniflare). Single file: `npx vitest run test/gateway.test.ts`. Pure-logic files need no workerd: `npx vitest run test/model-caps.test.ts --config vitest.unit.config.ts` (also verified for `token-saver`). |
| `npm run build` / `deploy` | Builds admin, then `wrangler deploy --dry-run --outdir dist` / `wrangler deploy`. |
| `npm run types` | Regenerates committed `worker-configuration.d.ts` (~650 KB). Run after **any** binding/var/secret change in `wrangler.toml`; reading a new `env.*` fails typecheck until you do. |
| `npm run key:generate` | Prints an `ar_…` router key + SQL `INSERT` for its SHA-256 hash. D1 stores only the hash. |

CI (`.github/workflows/test.yml`, push/PR, Ubuntu, Node 22): `npm ci`,
`npm test`, `npm run typecheck`.

Local setup (from `README.md`):

```sh
npm ci
cp .dev.vars.example .dev.vars   # fill secrets; keep mode 0600; never commit
npx wrangler d1 migrations apply DB --local
npx wrangler d1 execute DB --local --file examples/seed.sql   # optional; ids may not exist on your accounts
npm run key:generate           # run the printed INSERT locally
```

### Windows / Termux test caveats (verified on a Windows checkout)

- `npm test` runs on Windows (116/117; see CSP/CRLF below). Termux/Android has
  no workerd binary, so `npm test`/`wrangler dev` fail there before running —
  use `vitest.unit.config.ts` or the harness below.
- `npm run typecheck` fails on Windows in `check-i18n.mjs` only: it builds
  paths from `URL.pathname`, producing `C:\C:\...`. The two `tsc` halves pass
  (`typecheck:worker`, `typecheck:admin` after `admin:build`). Full
  `typecheck` passes on Linux/CI.
- CRLF checkouts (`core.autocrlf=true`, no `.gitattributes`) change the inline
  bootstrap's bytes, so `test/admin.test.ts`'s CSP test fails (hash in
  `access.ts` is for the LF version). That is the 1 failure above.

### No-Wrangler harness (68 scenarios, verified passing on Windows)

`test-local.ts` + `local.ts` + `mock-provider.ts` + `cloudflare-stub.ts` run the
**real** Hono app under Node: D1 over `node:sqlite` with real migrations, KV
over a `Map`, DOs as plain instances of the real `AccountCooldown`, fetch-mocked
upstreams. Root-level files, deliberately outside `src/` so Worker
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

Windows: the `node_modules/.bin/esbuild` shim needs `sh` in PATH — use
`node node_modules/esbuild/bin/esbuild <same args>` with an outfile under
`%TEMP%\opencode\...`, run it, then delete the bundle (not gitignored by name).

## Architecture (wiring that isn't obvious from filenames)

- **Entry**: `src/index.ts` — request-id/`no-store`, CORS + hop guard + router-key
  auth + rate limit + large-POST slots on `/v1/*` and `/v1beta/*`, all gateway
  routes, mounts `/mcp` and `/admin`, exports `AccountCooldown`, default export
  is `fetch` + `scheduled`. Tests drive `exports.default.fetch(...)` / `app`.
- **Heart**: `src/router.ts` (`routeChat`). Target resolution, first hit wins:
  a. exact combo alias (`models`+`model_routes`, enabled only);
  b. `<provider>/<upstreamModel>` prefixed id, gated by `provider_models`;
  c. `auto`/bare catalog id across accounts (≤8 targets, top model per account).
  Existing-but-disabled model → 404 `model_not_found`; enabled with zero enabled
  routes → 503 `no_provider`. Per-key `allowed_models` scope (migration 0017)
  makes out-of-scope models indistinguishable from unknown (404).
- **Capability/context filter** from cached catalog metadata: known-absent
  tools/vision, or prompt (chars/4) + 256-token margin over the window → skip.
  **Unknown metadata passes.** No match → 400 `no_capable_target`. Output limits
  clamp per-target to the known window; only Anthropic gets a default.
- **Health**: one batched DO snapshot (`src/routing-health.ts`, cached 5s
  per-isolate; snapshot failure = treat healthy, never cache the failure).
  ONE shared DO instance (`ROUTING_OBJECT`): per-(account,model) breaker, reauth
  holds, TTFB samples, round-robin turns. Active holds skipped; if only
  soft-open targets remain, probe the soonest to reopen.
- **Ranking** by combo strategy: `priority` (default; rendezvous hashing only
  breaks equal priorities, keyed on model+system+first-turn+tools),
  `round_robin` (DO counter), `weighted` (exponential race), `fastest` (TTFB
  EWMA; unsampled/stale get explored), `cheapest` (free/catalog price first).
- **Credentials per target**: encrypted D1 credential first, else legacy
  `PROVIDER_API_KEYS` by `secret_ref`; no credential = skip target. Half-open
  probe claimed before execute.
- **Failure classification → fallback**: transient (429/5xx/timeout) counts
  toward the breaker — 2 failures or one 429 opens it, backoff 10s doubling,
  cap 10min, longer `Retry-After` wins; 401/403 → account reauth hold 30min;
  content-blocked → 12s hold; model-not-found → 10min hold; context-overflow
  400 → prefer larger-context target, no cooldown; client 400/413/422 returned
  immediately; other 4xx allows exactly one fallback, no cooldown. Health
  writes via `waitUntil` except synchronous transitions (probe claims).
- **Protocols**: `/v1/messages` and `/v1/responses` translate to the internal
  `ChatRequest` (OpenAI chat shape) and re-render via `messagesOutput`/
  `responsesOutput`; Gemini `generateContent`/`streamGenerateContent?alt=sse`/
  `countTokens` (`/v1/models/:action`, `/v1beta/*`) the same way via
  `gemini-input`/`gemini-output`. New protocol = input translator + output
  renderer, reuse `routeChat`. `count_tokens`/`countTokens` are local chars/4,
  no provider call. Embeddings/images go through `src/passthrough.ts`.
- **Catalog** (`src/catalog.ts`): `adapter.models()` → ids/meta (context,
  pricing, tools/vision/reasoning) → KV `catalog:v2:<provider>:<account>`
  (1h fresh, 7d stale fallback). Cron `*/5 * * * *`
  (`scheduledCatalogRefresh`) refreshes one rotated account per tick.
- **Token Saver** (`src/token-saver.ts`) runs inside `routeChat` for
  Chat/Messages/Responses and is **on by default** — tests asserting exact
  upstream tool-result text must disable it (`gateway_settings` row) or send
  `x-anyrouter-no-compress: 1`. Settings changes can take up to 30s to reach
  other isolates.
- **Proxy egress** (`src/net/`, ported from Floway): userspace TLS because
  workerd `startTls` cannot wrap a post-handshake socket. Per-account encrypted
  `provider_accounts.proxy_url` (migration 0018) wins, else `PROVIDER_PROXIES`
  secret by `secret_ref`, else `DEFAULT_PROXY_URL`. Dial failure *before any
  bytes are sent* falls back to direct fetch; passthrough uses the same stacks.
- **Usage** (`src/usage.ts`): deferred batched `usage_logs` inserts (25ms/32
  rows) via `waitUntil`; unknown tokens/cost stay `NULL` (except `:free` → 0
  heuristic). Built-in Anthropic native streams record status/latency with
  tokens `NULL`, not estimated.
- **Firecrawl** keys = encrypted dashboard list ∪ env `FIRECRAWL_API_KEY`
  (comma list), KV cooldowns per key. `search=auto` injects server-side
  `web_fetch`/`web_search`, non-stream only, max 3 rounds; `search=native` → 400;
  `auto` without a key → 503.
- **Bindings** (`wrangler.toml`): D1 `DB`; KV `SEARCH_CACHE` (catalog, Firecrawl
  cache/cooldowns, rate-limit counters, admin lockout, Antigravity OAuth state);
  DO `ACCOUNT_COOLDOWN` (SQLite, tag `v1`); Assets `ADMIN_ASSETS`
  (`run_worker_first`, so Basic auth precedes static files). Required secrets:
  `PROVIDER_API_KEYS`, `ADMIN_CREDENTIALS_KEY`, `ADMIN_PASSWORD`. Optional:
  `ANTIGRAVITY_CLIENT_SECRET`, `FIRECRAWL_API_KEY`, `PROVIDER_PROXIES` (JSON map).
  Vars: `ADMIN_USERNAME`, `RATE_LIMIT_RPM` (300), `CORS_ALLOWED_ORIGINS`,
  `SSE_KEEP_ALIVE_MS` (15s), `LARGE_REQ_SLOTS` (2), `DEFAULT_PROXY_URL`, and
  catalog filters `BLOCK_PROVIDERS`/`BLOCK_PATTERNS`/`KEEP_EMBEDDINGS`/`ONLY_FREE`.
- **Migrations** 0001–0018 (no 0016; do not renumber). 0011 made
  `provider_accounts.provider` free-form text — new built-in providers need
  **no** migration.

## Providers

Every adapter implements `ProviderAdapter` (`src/providers/types.ts`):
`request(call, apiKey)`, `completion(body, call)`, `stream(call)`, plus optional
`models()`, `recover()`, `nativeMessages()`, `inspectNativeStream()`. All emit
the OpenAI chat shape with `model` rewritten to the client alias. Fetch
plumbing (timeouts, `redirect:"error"`, body caps, redaction, retry-on-recover)
lives in `execute.ts`/`sse.ts` — do not reimplement fetch in adapters.

- **Adding a built-in**: implement the adapter, register it in
  `src/providers/index.ts` `adapters`. Accounts, combos, catalog, and admin UI
  (via `/api/config` `providers`) pick it up automatically. Several providers
  are thin `createOpenAICompatibleAdapter` instances in `openai.ts` with
  hardcoded HTTPS URLs; `openrouter`/`pirouter` set `isRouter: true`.
- **Custom providers** (`openai-compatible`/`anthropic-compatible`) are
  per-account, not registry entries: `provider_accounts.custom_config` JSON
  (base URL, auth style, encrypted extra headers under `<accountId>:headers`,
  saved model list with alias/context/capabilities). `src/providers/custom.ts`
  wraps the built-in adapters. Base URL rules are strict: public HTTPS, no
  credentials/query/fragment, private/loopback/link-local IPs and this
  Worker's own origin rejected. OpenAI base is *before* `/chat/completions`
  (typically `…/v1`); Anthropic base is *before* `/v1/messages` (no `/v1`).
  A saved list (`models_source:"fetch"`) is user-editable and **not**
  overwritten by live discovery; aliases resolve to the real id before
  capability checks, cooldowns, and execution.
- Notable: `anthropic.ts` bidirectional translation + native Messages
  passthrough (bytes/signatures preserved); `agentrouter.ts` heuristic
  `/responses` vs `/chat/completions`, learned set flipped by `recover()`;
  `freepi.ts` CLI-shaped headers, per-account/day session id, `recover()`
  releases the session lease but the 429 still counts; `antigravity.ts`
  Cloud Code Assist envelope, credential is a JSON token bundle
  `{accessToken, refreshToken?, projectId?, email?}`.

### Streaming invariants (easy to break, covered by tests)

- Router waits for the **first output frame** before committing; before that,
  fallback is allowed. After commit, **never** switch provider — emit a
  protocol-specific error frame, no `[DONE]`.
- Translated streams must reach a provider terminal event; EOF without one is
  `stream_incomplete`, not success.
- Native Anthropic streams relay bytes verbatim (built-in relays directly;
  Anthropic-compatible inspects complete frames first, and a pre-first-content
  error can still fall back without leaking the prelude).
- Keep-alive comments (`: keep-alive`, `SSE_KEEP_ALIVE_MS`, 15s) only after the
  first real frame, only between complete frames.
- Start timeout 25s (per-adapter `requestTimeoutMs` overrides; covers full JSON
  or first SSE frame); stream cap 5min/target; upstream JSON cap 8 MiB.

## Conventions / traps

- TypeScript ESM, `strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`
  (`import type` for types); imports omit extensions (`./router`). Files
  `kebab-case.ts`; DB/row fields `snake_case`; Zod schemas camelCase ending
  `Schema`; admin components `*Page.svelte`/`*Modal.svelte`.
- Validation is Zod everywhere (`safeParse`, first issue returned). Bodies only
  via bounded readers in `src/api/json.ts` — never unbounded `request.json()`.
  Caps: gateway 1 MiB, admin mutations 16 KiB (256 KiB model-list saves),
  upstream errors 64 KiB.
- Errors via `errorResponse(status, code, message, {param, headers})`;
  `errorForPath(path)` picks Anthropic shape for `/v1/messages*`, plus
  `geminiErrorResponse`. Match this for new endpoints.
- Shared cross-layer types in `src/admin/contracts.ts` (framework-free, imported
  by the SPA) — extend contracts first, then UI. `admin/src/api.ts` is the only
  fetch layer.
- Svelte imports paraglide as `import * as m`. **Never bind a local `m`** (loop
  var/prop) — it silently shadows messages. New UI strings go in
  `messages/en.json` **and** `messages/id.json` (never edit generated
  `admin/src/paraglide/`); `check-i18n` fails `typecheck` on missing keys.
- Loop guard `x-anyrouter-hop` (max 3): router-to-router calls must use
  `routedProviderHeaders` (adds header for `isRouter` adapters, throws 508
  same-origin). Custom-provider URLs at this Worker are also rejected (508).
- Secrets are **never returned** by the admin API (masked/omitted) nor logged
  raw. Router keys shown once; only SHA-256 stored. `ADMIN_CREDENTIALS_KEY`
  rotation without re-encrypting makes stored credentials undecryptable —
  treat as permanent.
- Logging: one-line JSON via `console.error/warn` with a `message` field;
  upstream-derived text always through `redact`/`redactUpstreamError`
  (300-char cap). Client-facing upstream errors are sanitized summaries only.
- Admin account/model mutations must invalidate KV
  (`invalidateAccountModelCache`) and routing health (`invalidateRoutingHealth`)
  or changes lag behind the 1h catalog TTL / 5s–30s isolate caches.
- Commits: short conventional prefixes (`feat:`, `fix(admin):`, `fix:`) in
  English, body explains *why*. README/comments mix Indonesian and English —
  match the file you are editing.

## Admin

- `protectAdmin` (`src/admin/access.ts`): HTTP Basic, `ADMIN_USERNAME`, both
  fields SHA-256 + `timingSafeEqual`; 503 until `ADMIN_PASSWORD` set; KV lockout
  after failed logins (only presented-but-invalid credentials count, per
  `CF-Connecting-IP`); non-GET/HEAD requires same-`Origin` and (except DELETE)
  `application/json`; sets CSP/`no-store`.
- **CSP hash trap**: `access.ts` hardcodes `sha256-…` of the inline theme
  bootstrap in `admin/index.html`, whitespace included. Editing that script
  breaks the hash (theme silently fails; `admin.test.ts` catches it) — update
  the hash in the same change. Hash on LF bytes; CRLF checkouts differ.
- API under `/admin/api/*` (`src/admin/routes.ts`, `store.ts`): accounts
  (encrypted credentials, per-account model selection, account test, proxy URL),
  combos (`models.strategy` + `model_routes` batches), router keys (per-key
  `allowed_models` scope; permanent delete requires prior revoke), Firecrawl
  keys (encrypted, masked), cooldown reset, Token Saver settings
  (`GET/PUT /api/settings/token-saver`), FreePi device login, Antigravity OAuth
  start/poll, custom `fetch-models` preview (saves nothing). `GET /api/config`
  aggregates everything the SPA needs, incl. usage summary/logs.
- SPA pages (`admin/src/`): `Dashboard`, `AgentSetupPage`, `ProvidersPage`,
  `ModelsPage`, `CombosPage`, `KeysPage`, `WebFetchPage`, `TokenSaverPage`
  (there is no `SkillsPage`). Dashboard must work behind any hostname: `/` and
  `/assets/*` are proxied through the Worker so Basic auth runs first;
  `/admin/` → 308 `/admin`.

## Testing

- Vitest (`test/*.test.ts`) runs real D1 (migrations via `readD1Migrations`)
  and real DOs in the Cloudflare pool; outbound `fetch` stubbed with
  `vi.stubGlobal`. Pattern: seed accounts/combos/router-key-hash in
  `beforeEach` via `env.DB.batch`, drive `exports.default.fetch(...)`, assert
  upstream bodies from mock calls and breaker state via the DO `snapshot`.
  `vitest.config.ts` injects fake secrets (`test-openai`, …); tests mostly use
  legacy `secret_ref` credentials, encrypted paths in admin/custom-provider tests.
- The harness (68 scenarios: auth, translation, strategies, breaker/fallback,
  admin, secrecy, redaction, rate limit, proxy) overlaps the Vitest suite
  heavily — when changing routing/streaming/admin, adjust **both** suites if
  represented in both.
- `npm test` builds the admin first, so a Svelte build failure looks like a
  test failure. Before finishing: `npm run admin:build` (clean checkout),
  then typecheck (see Windows caveat), then tests.

## Gotchas

- `search`: `off`/absent = normal; `auto` = Firecrawl server tools,
  non-stream only; `native` always 400. `stream_options` requires
  `stream:true` (Zod refine). `max_completion_tokens` wins over `max_tokens`
  (transform deletes the latter) — preserve in schema changes.
- Responses is stateless: `store` ignored, history via `input`;
  `previous_response_id` rejected, not honored.
- Anthropic targets: router supplies default `max_tokens` (clamped to remaining
  context) when none requested; OpenAI targets get none.
  `unsupported_max_tokens` errors trigger a one-shot retry with the other field
  name inside `execute.ts`.
- Rate limiting is KV fixed-window (no exact limiting), per router key.
- Deploy: create D1/KV, fill real IDs in `wrangler.toml`, `d1 migrations apply
  DB --remote`, secrets file **outside** the repo with `0600` perms; first
  deploy with `--secrets-file`, later deploys preserve Worker secrets. Never
  deploy `.dev.vars`. The `[secrets] required` list must stay in sync with what
  code reads as mandatory.
- Non-search tools are executed by the client, never the gateway. A prompt may
  be sent to more than one provider if fallback occurs.
