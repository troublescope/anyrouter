# AnyRouter

OpenAI-compatible AI gateway on Cloudflare Workers (Hono + TypeScript): one
client-visible model alias ("combo") routes to one or more provider accounts,
with fallback, circuit breakers, and protocol translation (OpenAI Chat /
Responses, Anthropic Messages, Gemini). Admin dashboard: **Svelte 5** SPA at
`/admin`, protected by HTTP Basic auth.

## TL;DR

```sh
# Local (Node ≥ 22.12)
npm ci
cp .dev.vars.example .dev.vars && chmod 600 .dev.vars   # fill in the secrets
npx wrangler d1 migrations apply DB --local
npm run key:generate                                    # then run the printed INSERT
npm run dev                                             # http://localhost:8787  (admin: /admin)

# Deploy (D1 + KV resources must exist; their IDs live in wrangler.toml)
npx wrangler d1 migrations apply DB --remote
npm run deploy -- --secrets-file ~/.config/anyrouter/production.env  # first deploy only, 0600 file outside the repo
npm run deploy                                                                 # later deploys keep existing secrets
# → https://anyrouter.<subdomain>.workers.dev/admin
```

More: [Quick start](#quick-start) · [Deploy](#deploy-to-workers) ·
[Claude Code / Codex](#connecting-claude-code-and-codex)

## Features

- **Protocols**: OpenAI Chat Completions, OpenAI Responses, Anthropic
  Messages (+ `count_tokens`), Gemini `generateContent` — all translated to
  one internal routing engine. Embeddings and images pass through to an
  OpenAI-compatible upstream. Stateless MCP endpoint at `POST /mcp`.
- **Providers**: built-in `openai`, `anthropic`, `openrouter`, `agentrouter`,
  `opencode`, `freepi`, `fortytwo`, `megaseek`, `nvidia`, `numes`, `pirouter`,
  `xingchi`, `jarvis`, `antigravity`, plus per-account custom `openai-compatible` /
  `anthropic-compatible` providers configured in the dashboard. PiRouter
  accounts take a plain `sk-pi-…` API key (created in the PiRouter console —
  no OAuth/connect flow) and its `vendor/model` catalog is discovered from
  `/v1/models` like any OpenAI-compatible upstream.
  For Xingchi, select **Providers → Add provider → Xingchi** and enter your Xingchi API key.
  AnyRouter discovers the key's models at `https://api.xingchiapi.com/v1/models` and sends
  generation requests to `/v1/responses`. Choose an ID from **Models** such as
  `xingchi/gpt-6.1-sol`. A `403 client_not_allowed` means Xingchi restricts the calling client.
  For Jarvis AI, select **Providers → Add provider → Jarvis AI** and enter your
  `jarvisai.to` key. AnyRouter discovers models at `https://jarvisai.to/v1/models` and sends
  generation requests to `/v1/responses` — Jarvis AI only supports the Responses API and
  rejects non-streaming requests, so AnyRouter always streams upstream and collects the
  stream into a JSON completion for non-streaming clients.
- **Combos**: alias → ordered targets, capability/context filtering, strategies
  `priority` (default), `round_robin`, `weighted`, `fastest` (TTFB EWMA),
  `cheapest`.
- **Resilience**: per-(account, model) circuit breaker, reauth holds,
  half-open probes, fallback before the first streamed frame commits.
- **Dashboard**: accounts (encrypted credentials, per-account proxy URL),
  combos, router keys with per-key model scope, usage logs, Token Saver
  settings. Changes apply immediately — no redeploy.

## Quick start

```sh
npm ci
cp .dev.vars.example .dev.vars
chmod 600 .dev.vars
npx wrangler d1 migrations apply DB --local
npx wrangler d1 execute DB --local --file examples/seed.sql   # optional example data
npm run key:generate
```

Fill `PROVIDER_API_KEYS` in `.dev.vars`, then run the `INSERT` the generator
prints. Keep the generated `ar_…` value somewhere safe — D1 stores only its
SHA-256 hash (256-bit random key). Never commit `.dev.vars` or put keys in a
seed file.

```dotenv
PROVIDER_API_KEYS='{"openai-primary":"<openai-key>","anthropic-primary":"<anthropic-key>"}'
# Optional, only for Antigravity accounts (no hardcoded fallback):
# ANTIGRAVITY_CLIENT_SECRET='<antigravity-oauth-client-secret>'
# Optional var: per-router-key requests/minute (default 300, see wrangler.toml):
# RATE_LIMIT_RPM='300'
```

The `secret_ref` in D1 names a property of that JSON object; accounts without
a resolvable credential are skipped. Adjust `upstream_model` in
[`examples/seed.sql`](examples/seed.sql) before seeding if the example models
don't exist on your accounts. Operators can disable an alias/account with
`enabled = 0`, revoke a key via `revoked_at = unixepoch()`, or set `expires_at`
as a Unix-seconds timestamp.

```sh
npm run dev
```

For coding clients, follow the [manual and AI agent setup guide](docs/agent-setup.md).

Use base URL `http://localhost:8787/v1` with a router key in any OpenAI SDK:

```sh
curl http://localhost:8787/v1/models \
  -H "Authorization: Bearer $ROUTER_KEY"

curl -N http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $ROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"router-default","messages":[{"role":"user","content":"Explain D1 in one sentence."}],"stream":true,"stream_options":{"include_usage":true}}'
```

## Connecting Claude Code and Codex

Create an alias with an active target and use a **router key** (`ar_…`), never
a provider key. Examples below use the `router-default` alias from the seed.

**Claude Code** uses a base URL without `/v1`:

```sh
ANTHROPIC_BASE_URL=http://localhost:8787 ANTHROPIC_API_KEY="$ROUTER_KEY" claude --model router-default
```

Use a single router credential. If `ANTHROPIC_AUTH_TOKEN` is also set, unset
it or make it equal to `ANTHROPIC_API_KEY`.

**Codex CLI** uses `/v1/responses`. Add to `~/.codex/config.toml`:

```toml
model_provider = "anyrouter"
model = "router-default"

[model_providers.anyrouter]
name = "Anyrouter"
base_url = "http://localhost:8787/v1"
env_key = "ROUTER_KEY"
wire_api = "responses"
```

Export `ROUTER_KEY` before running `codex`. Responses is stateless here:
`store` is ignored and history travels via `input`, not `previous_response_id`.

## Behavior

- **`GET /v1/models`** lists active aliases with at least one active account.
  When the catalog provides metadata, combo aliases include the minimum known
  `context_length` and `capabilities` (`tools`, `vision`, `reasoning`);
  unknown values are omitted. `reasoning.levels` lists effort variants for
  `reasoning_effort` (Chat) or `reasoning.effort` (Responses). `inferred: true`
  marks model hints, not guaranteed levels. Explicit custom model `reasoning_efforts`
  override hints. Combos intersect known levels; `auto` advertises potential levels
  across routes. See [OpenCode variant mapping](examples/anyrouter-variants.mjs).
  This is not an upstream health or credential check.
- **`POST /v1/chat/completions`** supports JSON/SSE, a single choice, and
  function tool calls. Supported parameters: [`src/api/chat-schema.ts`](src/api/chat-schema.ts).
  Non-search tools are executed by the **client**, never the gateway.
- **`POST /v1/messages`** accepts Anthropic format (text, images, tools, and
  thinking for native targets that support it); native streams are relayed
  byte-for-byte. **`POST /v1/messages/count_tokens`** is a local `chars/4`
  estimate — no provider call.
- **`POST /v1/responses`** accepts text or message/function history and
  returns Responses JSON/SSE with usage when available.
- **Gemini** — `POST /v1/models/{model}:generateContent`,
  `:streamGenerateContent?alt=sse` (`alt=sse` required), and `:countTokens`
  (local `chars/4` estimate), plus `GET /v1beta/models`. Translated into the
  same internal router (text, inline images, function calls/responses,
  `generationConfig`).
- **Embeddings & images** — `POST /v1/embeddings` and
  `POST /v1/images/generations` pass through to an OpenAI-compatible base
  (built-in or custom `openai-compatible`) with the upstream model
  substituted; upstream status/body are preserved verbatim, fallback only on
  429/5xx.
- **Per-key scope** — set **Allowed models** when creating a router key
  (comma-separated aliases) or the `allowed_models` column in D1 (migration
  `0017`): a scoped key can only use those aliases and `/v1/models` is
  filtered accordingly; anything outside scope returns
  `404 model_not_found`, indistinguishable from an unknown model. Revoked
  keys can be permanently deleted from the dashboard history (per-key
  **Delete**, or **Clear revoked** for all of them); past usage rows are kept
  with the key reference cleared.
- **Proxy egress** — per-account **Proxy URL** field in the dashboard (stored
  encrypted, takes precedence), or the optional `PROVIDER_PROXIES` secret
  (`{"<secret_ref>":"socks5://user:pass@host:port"}`) / `DEFAULT_PROXY_URL`
  var for all accounts. Schemes: `http(s)://` (CONNECT), `socks5://`,
  `trojan://password@host:port?sni=…&allowInsecure=1`. The proxy handshake
  runs plaintext, then the connection is upgraded to userspace TLS inside the
  tunnel (workerd's native `startTls` cannot wrap a socket that already
  exchanged bytes). A dial that fails before any request bytes are sent falls
  back to direct `fetch`; the dashboard's account Test button goes through
  the same proxy.
- **Token Saver** is on by default for Chat Completions, Messages, and
  Responses. Only text tool results are processed: starting at 2,048
  characters, up to 16,384 characters for the two most recent tool rounds and
  2,048 for older ones. Error results get a 32,768-character cap with no
  per-line trimming; diffs are only cleaned and deduplicated. Images and
  binary-looking data are untouched. `[anyrouter: … omitted]` marks truncated
  output — re-run the tool with a smaller range to get the missing part.
  Configure via **Dashboard → Endpoint settings** or
  `GET`/`PUT /admin/api/settings/token-saver`
  (`enabled`, `minSize`, `recentCap`, `oldCap`); changes can take up to 30s
  to reach other isolates. Send `x-anyrouter-no-compress: 1` to skip
  compression for one request; the response header `x-anyrouter-saved-tokens`
  reports estimated saved characters ÷ 4 (floored). Daily stats use UTC.
  Requires migration `0015_usage_saved_tokens.sql`.
- **Combos** filter targets by known tool support and context limits.
  Strategy `priority` (default) follows `model_routes.priority` and uses
  rendezvous hashing only to break ties. Others: `round_robin`, `weighted`,
  `fastest` (TTFB EWMA), `cheapest` (free models first). Set strategy and
  weights in the dashboard.
- **Fallback** skips targets in cooldown. Two transient failures or one `429`
  opens the per-(account, model) breaker; backoff starts at 10s and honors a
  longer `Retry-After`. `401`/`403` marks the account for reauth (30 min);
  `content-blocked` and `model_not_found` hold the target for 12s and 10 min
  respectively. Client input errors `400`/`413`/`422` return immediately, no
  fallback.
- **Streaming** never switches provider after the first frame; on failure the
  router emits an error frame without `[DONE]`. Per-target deadlines: 25s to
  obtain a complete JSON response or the first SSE frame; SSE capped at 5 min
  per target. Request body cap 1 MiB, upstream JSON response cap 8 MiB.
- **`search`** may be omitted or `off`. `auto` enables server-side `web_fetch`
  / `web_search` tools via Firecrawl (needs secret `FIRECRAWL_API_KEY`,
  non-streaming only, max 3 rounds; without a key → `503`). `native` always
  returns `400`.
- **Usage** is written to `usage_logs` (deferred batches): one final row per
  request with token counts, latency, and estimated cost — prompts are never
  stored. Missing text counts use roughly four characters per token and carry
  an `estimated` flag. Unknown prices stay `NULL` and are excluded from totals.

### Cost & Usage

Apply `0024_cost_tracking.sql` with `npx wrangler d1 migrations apply DB --local`
for development or `npx wrangler d1 migrations apply DB --remote` before deployment.
The first Worker request starts a background refresh. The existing five-minute
cron checks the D1 schedule and refreshes prices every 24 hours, retrying after
one hour on failure. Open **Cost & Usage → Manage prices → Sync now** to refresh
immediately. Requests completed before prices arrive can have unknown cost.

Local USD prices per million tokens take priority in the order manual, LiteLLM,
OpenRouter. Each priced request stores the selected rates in `price_snapshot`.
Deleting an override restores automatic pricing for future requests only.
`GET /admin/api/costs` accepts inclusive `from` and `to` dates (YYYY-MM-DD, UTC),
`model`, `provider`, and `token_name`. The three calendar cards always show
today, the last seven days, and the current month. The exchange rate and
display currency are preferences saved in this browser.

Set daily or monthly USD limits under **Router keys → Budget**. Reaching either
limit adds `X-AnyRouter-Budget: exceeded` in warning mode or returns HTTP 429 in
blocking mode. Checks use already logged costs, so simultaneous requests can
exceed the limit. Unpriced requests do not count toward budgets.

Upstreams are fixed in the adapters; clients cannot pick a URL. A router key
without scope can use every model in the database — restrict it with
**Allowed models** when a key should only reach a subset. Client rate limiting
is `RATE_LIMIT_RPM` per router key (default 300/min). Use HTTPS and consider
Cloudflare rate limiting before exposing the endpoint to others. With combos,
a prompt may be sent to more than one provider if fallback occurs.

## Architecture

```text
admin/                     Svelte 5 dashboard SPA (Vite); built before the Worker
src/
  index.ts                 Hono app: auth + rate-limit middleware, /v1/* routes, mounts /mcp and /admin
  router.ts                Target resolution, capability/context filtering, combo ranking, fallback (the core)
  storage.ts               D1 reads: router keys, combo targets, model list, legacy secrets
  catalog.ts               Provider model discovery → KV cache (1h fresh, 7d stale fallback)
  account-cooldown.ts      Durable Object (SQLite): breaker state, reauth holds, TTFB, round-robin
  credentials.ts           AES-256-GCM credential encryption, router-key hashing/generation
  usage.ts                 Deferred batched usage_logs inserts (waitUntil)
  rate-limit.ts            KV fixed-window limits + admin login lockout
  firecrawl.ts             /v1/webfetch + server-side search tools
  mcp.ts                   Stateless MCP JSON-RPC at POST /mcp
  api/                     Zod schemas, protocol translators, bounded JSON readers, error shapes
  providers/               Adapters + execution plumbing (timeouts, SSE, redaction)
  net/                     Proxy egress: userspace TLS, HTTP CONNECT / SOCKS5 / trojan dialers
  passthrough.ts           Embeddings/images relay over the same transports
  admin/                   Basic-auth guard + dashboard CRUD API
migrations/                D1 schema 0001–0018 (no 0016)
examples/seed.sql          Example provider/combo data; not applied automatically
scripts/generate-key.mjs   Router-key generator
test/                      Vitest suite (Cloudflare pool)
wrangler.toml              Bindings: D1 DB, KV SEARCH_CACHE, Durable Object ACCOUNT_COOLDOWN, Workers Assets
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the detailed design and
the agent-facing summary in [`AGENTS.md`](AGENTS.md).

## Deploy to Workers

1. Log in to the target Cloudflare account and create the resources if needed:
   ```sh
   npx wrangler login
   npx wrangler d1 create anyrouter
   npx wrangler kv namespace create search-cache
   ```
2. Put the real `database_id` and `SEARCH_CACHE` id in [`wrangler.toml`](wrangler.toml).
   The Durable Object is created by migration tag `v1` on deploy. KV
   (`SEARCH_CACHE`) backs the model-catalog cache, per-key rate limits,
   Firecrawl cache/cooldowns, Antigravity OAuth state, and admin login lockout.
3. Apply the schema to production D1. Skip the local seed if you'll configure
   everything from the dashboard:
   ```sh
   npx wrangler d1 migrations apply DB --remote
   ```
4. For the first deploy only, create a secrets file with `0600` permissions,
   **outside** the repo. Three secrets are required (`wrangler.toml`
   `[secrets] required`): `PROVIDER_API_KEYS`, `ADMIN_CREDENTIALS_KEY`,
   `ADMIN_PASSWORD`. Keep `ADMIN_CREDENTIALS_KEY` safe and never regenerate
   it on redeploy — rotating it without re-encrypting makes stored provider
   credentials unreadable.
   ```sh
   secrets="$HOME/.config/anyrouter/production.env"
   mkdir -p "$(dirname "$secrets")"
   (umask 077; set -C; printf 'PROVIDER_API_KEYS={}\nADMIN_CREDENTIALS_KEY=%s\nADMIN_PASSWORD=%s\n' \
     "$(openssl rand -base64 32)" "<dashboard-password>" > "$secrets")
   npm run deploy -- --secrets-file "$secrets"
   ```
   `PROVIDER_API_KEYS={}` is enough if every account will be created from the
   dashboard; `ADMIN_PASSWORD` is the `/admin` login password (without it the
   dashboard returns `503`). Never upload `.dev.vars` to production. After the
   first deploy, plain `npm run deploy` preserves the existing Worker secrets.

### Dashboard: HTTP Basic auth

The `/admin` dashboard is protected by HTTP Basic auth — **not** Cloudflare
Access (the code no longer validates Access JWTs; `CF_ACCESS_*` vars are
unused):

- Username: var `ADMIN_USERNAME` (default `admin`).
- Password: secret `ADMIN_PASSWORD` — required; until it is set, every
  `/admin` request returns `503 auth_not_configured`. Five failed logins
  trigger a temporary KV lockout.
- `/v1/*` is unaffected and still requires a router-key Bearer token (`ar_…`).

Open `https://anyrouter.<subdomain>.workers.dev/admin` (or your custom
domain) and log in. Add a provider account, create an alias/combo with targets
in priority order, then create a router key. Use `https://<host>/v1` as the
client base URL and the combo alias as `model`. A custom domain is optional —
the `workers.dev` URL works out of the box — but consider your own hostname so
client URLs don't change if the workers.dev subdomain is ever disabled.

Account, combo-order, and router-key changes are written to D1 immediately —
no SQL, no redeploy. Provider keys are edited via **Edit**; the previous value
is never sent back to the browser. A key created in the dashboard supersedes
the legacy `PROVIDER_API_KEYS` entry for that account. Router keys are shown
once at creation; only their hash is stored. **Revoke** cuts access on the
next request.

## Configuration

| Required secret | Purpose |
|---|---|
| `PROVIDER_API_KEYS` | Legacy JSON map `secret_ref → provider key`. `{}` is fine if all credentials are entered in the dashboard. |
| `ADMIN_CREDENTIALS_KEY` | 32 random bytes, base64. AES-256-GCM key for stored provider credentials. Treat as permanent. |
| `ADMIN_PASSWORD` | `/admin` Basic-auth password. |

| Optional secret | Purpose |
|---|---|
| `ANTIGRAVITY_CLIENT_SECRET` | Only needed to add/refresh Antigravity accounts. |
| `FIRECRAWL_API_KEY` | Comma-separated Firecrawl keys; enables `search=auto` and `/v1/webfetch`. |
| `PROVIDER_PROXIES` | JSON map `secret_ref → proxy URL` for per-account egress. |

| Var (`wrangler.toml`) | Default | Purpose |
|---|---|---|
| `ADMIN_USERNAME` | `admin` | `/admin` username |
| `RATE_LIMIT_RPM` | `300` | Per-router-key requests/minute |
| `CORS_ALLOWED_ORIGINS` | `*` | Browser origins allowed on `/v1/*` |
| `SSE_KEEP_ALIVE_MS` | `15000` | Streaming keep-alive comment interval |
| `LARGE_REQ_SLOTS` | `2` | Concurrent large (≥256 KB) POSTs admitted per isolate |
| `DEFAULT_PROXY_URL` | _(empty)_ | Fallback proxy for all provider egress |

## Development

```sh
npm run typecheck    # worker + admin TypeScript
npm run admin:build  # build the dashboard into admin/dist (required before dev/deploy/test)
npm test             # Vitest (Cloudflare pool)
npm run build        # dry-run deploy — uploads nothing
npm run types        # regenerate worker-configuration.d.ts after binding/var/secret changes
```

Notes:

- `npm test` builds the admin first, so Svelte build failures surface as test
  failures.
- The Vitest suite needs a platform where workerd runs (Linux/macOS/CI). On
  Android/Termux, workerd has no binary (`Unsupported platform: android arm64`)
  and both `npm test` and `wrangler dev` fail to start; remote-only commands
  (`deploy`, `d1 … --remote`, `whoami`) still work if you patch the local
  workerd shim in `node_modules/{miniflare,wrangler}/node_modules/workerd/lib/main.js`
  to fall back to a no-op binary instead of throwing. The patch is wiped by
  `npm ci`. For local logic testing on Termux/Windows, use the no-Wrangler
  Node harness described in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
- There is no CI, lint, or formatter configured — don't invent commands for them.
