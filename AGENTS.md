# AnyRouter

## Setup and generated files

- Use Node ≥22.12 and `npm ci` at the root for both the Worker and Svelte admin. `package.json` overrides `workerd` for the Cloudflare test pool.
- Run `npm run admin:build` before standalone typechecks, Worker/admin tests or Playwright on a fresh checkout. It checks translations, generates `admin/src/paraglide/` and builds `admin/dist/`. `npm test`, `dev`, `build` and `deploy` already run it. `npm run dev` builds the SPA once before starting Wrangler; rebuild after UI changes.
- For local development, fill `.dev.vars` from `.dev.vars.example`, run `npx wrangler d1 migrations apply DB --local`, then `npm run key:generate` and execute its printed INSERT against local D1. Only the hash is stored.
- After binding, var or secret changes in `wrangler.toml`, run `npm run types` and commit `worker-configuration.d.ts`. `npm run build` is a dry run; `npm run deploy` publishes but does not apply D1 migrations.
- Leave the `0016` migration gap intact. Apply pending migrations with `npx wrangler d1 migrations apply DB --remote` before deploying. Keep `ADMIN_CREDENTIALS_KEY` stable across deploys or existing encrypted credentials become unreadable.

## Verification

- CI installs Chromium with `npx playwright install --with-deps chromium --only-shell`, then runs `npm run verify:full`. `npm run verify` runs `npm test` → `npm run typecheck` (Worker, admin, i18n) → `npm run lint` (Svelte only) → `npm run check:bundle` (built admin JS + CSS). `verify:full` adds Playwright.
- `npm test` runs three suites after the admin build. Direct `npx vitest run` selects only `test/`. Use the matching config for a single file; append `-t "name"` to narrow further:
  - Worker/Miniflare: `npx vitest run test/gateway.test.ts`
  - Node, no workerd: `npx vitest run --config vitest.unit.config.ts unit/stream.test.ts`
  - Svelte/happy-dom: `npx vitest run --config vitest.admin.config.ts admin/test/app.test.ts`. `npm run test:watch` is admin-only.
- `npm run test:e2e` starts Vite preview on `127.0.0.1:4173/admin/` using the existing build. It neither rebuilds nor starts the Worker.
- `test/gateway.test.ts` applies D1 migrations, seeds fixtures and stubs upstream `fetch`. Await `waitOnExecutionContext(ctx)` before asserting deferred writes. For exact upstream tool-result text, send `x-anyrouter-no-compress: 1` to bypass Token Saver.
- Without workerd, see `docs/ARCHITECTURE.md` for the `test-local.ts` Node harness and both esbuild aliases. Build admin first. Keep overlapping routing, streaming and admin scenarios in sync with Vitest.

## Gateway boundaries

- `src/index.ts` translates Messages, Responses and Gemini generation into the same chat shape used by `routeChat` in `src/router.ts`. Add protocol input/output adapters in `src/api/` rather than duplicating fallback logic. Embeddings and images use `src/passthrough.ts`. Use the bounded body readers in `src/api/json.ts`.
- Implement `ProviderAdapter` and register built-ins in `src/providers/index.ts`; no migration is needed. Custom providers are per-account config in `src/providers/custom.ts`. Keep transport, retries and streaming in `src/providers/execute.ts` and `sse.ts`.
- Preserve fallback until the first real output frame. After commit, never switch providers: emit the protocol error frame without `[DONE]`. Translated SSE ending without a terminal event is `stream_incomplete`. Only send heartbeats between complete frames after output starts. Preserve native Anthropic bytes.
- Account edits affect more than D1. Reuse `invalidateProviderAccountConfig` in `src/admin/routes.ts` for routing health, credentials and model cache invalidation; credential updates also clear shared Durable Object state via `afterCredentialUpdate`.

## Admin coupling

- Share API types through `src/admin/contracts.ts` and call `/admin/api/*` through `admin/src/api.ts`. Worker mutation tests need a same-origin `Origin` header and, except for DELETE, `Content-Type: application/json`.
- Add UI keys to both `messages/en.json` and `messages/id.json`. Reserve `m` for Paraglide: local bindings can shadow messages and `scripts/check-i18n.mjs` scans `m.*` textually.
- The inline theme script in `admin/index.html` is hashed byte-for-byte, including whitespace. Keep LF as pinned by `.gitattributes`; update the CSP hash in `src/admin/access.ts` with any script change. Rebuild admin and run `npx vitest run test/admin.test.ts -t "inline theme"`.
