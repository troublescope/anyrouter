# Floway runtime study and Anyrouter baseline

14 December 2026 · Phases 0–1 · [Floway c898bea](https://github.com/Menci/Floway/tree/c898beae0f121f89a65ecd7847a4369516b5cd6e) · Anyrouter working tree at `472f2f1`, including local edits. Floway paths below are relative to that revision. Source review only for Floway. Measurements are local Anyrouter observations.

## Decision

Prioritize large-input routing and stream lifetime. Tied priorities and high SSE event counts cost more CPU in repeated local runs. Both gateways parse JSON and process streaming events. There is no evidence that swapping frameworks, copying Floway's default transport, or omitting validation would fix 1102.

[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) specify 10 ms CPU per HTTP request on Free and 128 MB per isolate shared across concurrent requests. [1102](https://developers.cloudflare.com/workers/observability/errors/) covers CPU and memory exhaustion. Check invocation outcomes for `exceededCpu` versus `exceededMemory` by version before attributing production failures. No production metrics were accessed. Waiting on I/O affects latency and how long memory stays live. Background CPU still counts.

## Architecture map

| Area | Floway | Anyrouter |
|---|---|---|
| Packages | Current pnpm layout uses `gateway/`, `libs/`, `upstreams/`, `platforms/`, `web/`, `tools/`, `docker/`. `gateway/app/src` composes Hono and the built-in registry. | Worker and Hono in `src/index.ts`, provider registry in `src/providers/index.ts`, Svelte 5 + Vite in `admin/`. |
| Inbound and translation | `gateway/data-plane/src/routes.ts` → `hosts/http.ts` → `pipelines/compiled.ts` and protocol stages. `libs/protocols`, `libs/translate` and `libs/pipeline` separate wire codecs, shared intermediate representation and resource ownership. | `src/api` maps Chat, Responses, Messages and Gemini to ChatRequest. `src/router.ts` selects targets. `src/providers/execute.ts` and `sse.ts` drive adapters and output renderers. Native Messages has a separate path. `src/passthrough.ts` handles embeddings/images. |
| Storage | `gateway/repo/src/upstreams/models-sql.ts` decodes kind-specific configuration, mutable state, proxy selection and model cache metadata. `upstreams/<vendor>/{shared,runtime,control-plane,web}` separates contracts, requests, management and UI. | D1 accounts, encrypted credentials or legacy references, `custom_config`, provider model selections, aliases and routes. KV catalog, DO routing health. `src/storage.ts`, `catalog.ts`, `routing-health.ts`, `account-cooldown.ts`. |
| Auth and UI | `gateway/runtime/src/middleware/auth.ts`, `gateway/repo/src/sql.ts`. Blank username + `ADMIN_KEY` via login for dashboard access, separate user/API key permissions. `web/app/src/routes` covers upstreams, proxies, aliases, search, API keys, docs, playground, usage, performance, requests and administration. Agent Setup is also a `gateway/agent-setup` domain. | `src/admin/access.ts` Basic auth, same-origin mutations, CSP and lockout. Hashed gateway keys with revocation, expiry and model scope. `admin/src` dashboard, providers, models, combos, keys, Agent Setup, Web Fetch and Token Saver. `src/admin/contracts.ts` shares API types. |
| Deployment | `libs/platform` interfaces and the two `platforms/*/src/bootstrap.ts` entry points inject SQL, files, images, networking and scheduling. Cloudflare uses D1, R2, Images, KV image cache and an execution DO. Node uses SQLite, filesystem and SQLite image cache. Docker packages Node with a persistent volume. | `wrangler.toml` Worker, D1, KV, SQLite DO, scheduled catalog refresh and protected static assets. `local.ts` emulates bindings for Node tests. |

Source orientation included `README.md`, `AGENTS.md`, `CLAUDE.md` (points to AGENTS), `CHANGELOG.md`, `LICENSE` and the five `.agents/skills/*/SKILL.md` workflows. They cover Cloudflare bootstrap, binding verification and rollback, pricing research and catalog revisions, historical usage repricing, explicitly authorized production diagnostics, and local demo lifecycle. The changelog records destructive historical Responses resets and a TCP egress change. Neither is required by Anyrouter. No source scripts or deployment instructions were executed.

## Floway request path

All `pipelines/` and `hosts/` paths in this section are under `gateway/data-plane/src/`.

1. **Authentication and body.** `resolveAuthenticatedApiKey` looks up a raw key in SQL, then the user and effective settings. Migration `0111_client_settings.sql` defines a unique key. No cross-request positive auth cache was evident here. `hosts/http.ts` reads `arrayBuffer()` once, shares the bytes with optional archival, decodes UTF-8 and calls `libs/protocols/src/common/json.ts` `parseJSONWithRawNumbers`. It scans for special numeric tokens before choosing plain parse or a source-aware reviver. Multipart has a zero-copy attempt and a form-data fallback. `pipelines/chat/openai-chat-completions/stages/parse-http.ts` checks object, model and selected fields, then shallowly removes the model. No equivalent 1 MiB limit or large-POST semaphore was evident in this HTTP path. Parsing still requires the whole ordinary JSON body.
2. **Routing.** `pipelines/chat/openai-chat-completions/index.ts` composes request parsing, stream policy, affinity, candidate selection, failover and protocol-specific stages. `gateway/catalog/src/upstreams/resolution.ts` parallelizes alias, direct-model and group reads, then resolves aliases and access records. Upstream restrictions and operation support filter results. Migration `0105_drop_upstream_kind_check.sql` indexes model and upstream lookups with disabled state. `gateway/repo/src/models-cache-contract.ts` and `gateway/catalog/src/upstreams/models-refresh.ts` use persisted freshness (10 minutes), revision, explicit refresh, failure backoff and versioned publication. No assumption of a free in-memory route lookup.
3. **Outbound.** `pipelines/common/stages/dispatch-upstream.ts` invokes the selected upstream operation. `upstreams/core/runtime/src/http/body.ts` builds replayable bodies. For ordinary JSON it walks `jsonByteChunks` to count bytes and walks again when opened. `libs/protocols/src/common/json-encode.ts` uses `@discoveryjs/json-ext` and TextEncoder. `lazy-json.ts` plans file-backed fragments for LazyText. This does not automatically spill every prompt. `platforms/cloudflare/src/fetch.ts` pipes replayable uploads to a FixedLengthStream on the fetch path. Reopening helps retries but trades allocation against extra serialization work. Large individual strings still warrant measurement.
4. **Streaming.** `upstreams/core/runtime/src/pipeline/stages/decode-protocol-response.ts` and `libs/protocols/src/common` decode framed events. `pipelines/chat/common/lib/{translate,lowering-stream}.ts`, `libs/translate/src/ir` and the per-protocol response encoders adapt deltas, tools and terminal events for Chat, Responses, Anthropic and Gemini. Collect stages reassemble where a scalar response is required. `hosts/http.ts` lines 379–451 pull one nonempty serialized SSE frame at a time, with high water mark zero. No response tee. Optional dumps copy chunks and can retain a full stream. Protocol state, tool arguments and stateful Responses can also consume memory. `pipelines/common/lib/keepalive.ts` reuses a rolling 15 s timer and one abort listener with one pending step. `early-stream.ts` allows a 5 s grace period before early streaming, which can commit HTTP status before output. Client cancellation tears down the host call, aborts child scopes and discards owned resources. The repository explicitly requires scalar captures in stream closures.
5. **Failure handling.** `gateway/dial/src/{per-request,fetcher}.ts` handles proxy ordering and configurable dial deadlines. `pipelines/common/stages/run-failover.ts` walks candidates sequentially, stops on success or abort, cancels losing calls, stops on post-2xx mid-body transport failure and uses Retry-After to select an exhausted error. This selection does not sleep until the retry date. The early-stream grace is not an upstream deadline. No universal Anyrouter-style 25 s start and 5 minute stream deadline was evident in those stages. The source changelog reports 49 ms billed CPU for a 5 MiB fetch upload versus 750 ms for userspace TLS. Those are Floway's measurements for a different workload. Its direct TCP default accommodates long upstream silences.
6. **Cost and writes.** `pipelines/common/lib/metering.ts` detaches work from the response via pipeline scope and producer callbacks. `libs/pipeline/src/core/runtime/host.ts` and `hosts/http.ts` connect background work to host scheduling. `shared/telemetry/usage.ts` records usage and key last-use. `gateway/repo/src/sql.ts` uses hourly metric identities and conditional quantity updates with contention retries (up to 100), alongside SQL batching helpers in `sql-batch.ts`. Migration `0106_drop_usage_model_key.sql` indexes hour and key/hour. No general cross-request usage queue was evident. Optional dumps use background archival. The normal path avoids unconditional request logging and an independent stream consumer. Affinity codecs, numeric scans, optional transformations and persistence still cost CPU. There is no general guarantee of zero hashing, cloning or regex work.

## Anyrouter profile

`src/index.ts:94–163` authenticates before early declared-size rejection, rate checks and slot acquisition. `src/large-request.ts` treats missing lengths and POSTs ≥256 KiB as large. Default two slots per isolate, 300 ms wait, busy 503. Waiter count has no explicit cap. A TransformStream and pipeTo hold the slot through SSE. `src/api/json.ts` counts bytes, cancels on overflow, decodes chunks, joins and parses once. Zod then validates. Both the actual-byte limit and protocol-specific errors matter.

`src/router.ts:88–133` skips affinity hashing for one target or unique priorities. Ties serialize system/developer messages, first turn and tools, digest that string, then digest per tied target. `src/providers/freepi.ts` and `antigravity.ts` have separate conversation-derived IDs. `src/token-saver.ts` scans eligible tool text. `execute.ts:57–65` serializes each send. The optional redaction callback runs for admin testing only. Upstream errors have bounded reads and sanitized logs. `openai.ts:31–43` captures input for `input.model`. `router.ts` usage, health and stream tracking callbacks also reference input or metadata, and the waitUntil wrapper references Hono context. These are retention candidates pending heap verification.

`src/providers/sse.ts` gates the first output, decodes translated streams through TransformStream and eventsource-parser, maps and serializes deltas, and starts/clears a timer per waiting pull. Native Messages preserves bytes, with inspection for compatible providers. Cancellation releases readers. Post-commit failures use protocol errors without a successful terminator. `execute.ts` combines client and timeout signals, with a 25 s start default, adapter overrides and a 5 minute stream cap. Endpoint mismatch recovery is bounded. `router.ts` classifies client errors, cooldowns and fallback. Preserve these semantics.

`src/storage.ts` hashes the presented key and checks D1 on each request. `catalog.ts` has 1 h fresh / 7 d stale KV and 30 s routing metadata. `routing-health.ts` caches up to 512 entries with a 5 s snapshot TTL. Account/model changes invalidate catalog and health. `usage.ts` shares plain rows, with the originating request owning a 25 ms timer and D1 insert of up to 32 entries via waitUntil. `admin/store.ts` limits recent summary inputs to 10,000 or 1,000 rows. `admin/traffic.ts` caches 15 s, groups minute aggregates over at most seven days and limits recent logs to 20. Key/provider cardinality still affects grouped result size.

### Local measurements

Windows Node 24.16.0, esbuild bundle of `local.ts` with both Cloudflare stubs in temporary storage, real Hono, migrations, node:sqlite, Map KV and local DO instances. Synthetic bearer fixture, mocked global fetch with 5 ms first read, one chunk per delta, stop and DONE. POST `/v1/chat/completions`, declared length, one warm-up wave then forced GC, 12 waves of six concurrent clients per process, flush deferred work between waves. Three fresh processes per case, 216 measured requests per case, 1,512 total. Each checked HTTP success, expected delta count and DONE. Both combo targets used OpenAI adapters with separate fixture references. Large text was `abc ` repeated 230,000 times, approximately 230k by chars/4 only. Tool case used the same string in a tool result. No real provider or external traffic.

| Case | Bytes | Deltas | Process CPU ms/request, median [range] | Peak process RSS MiB, median | Completion p95 ms, median |
|---|---:|---:|---:|---:|---:|
| Small control | 1,103 | 16 | below resolution [0–0.22] | 85.1 | 18.8 |
| Single route | 920,079 | 16 | 2.82 [1.75–3.03] | 171.9 | 56.3 |
| Two priorities | 920,073 | 16 | 3.90 [2.18–5.19] | 151.0 | 56.3 |
| Tied priorities | 920,073 | 16 | 11.08 [10.21–13.24] | 176.0 | 72.2 |
| Tool, default compression | 920,281 | 16 | 3.25 [2.82–5.00] | 116.3 | 56.7 |
| Tool, compression bypass | 920,281 | 16 | 5.00 [4.13–8.68] | 171.5 | 56.6 |
| Single route, longer output | 920,079 | 256 | 9.99 [8.67–11.49] | 267.0 | 55.0 |

`process.cpuUsage()` user + system divided by completed requests includes the local client and response checks. Coarse Windows accounting yielded zero in two small runs. `process.resourceUsage().maxRSS` includes startup, client, mocks, SQLite and GC high water. p95 uses nearest rank from request creation through body consumption, excluding subsequent flush. The mock does not transmit the outbound body, simulate TLS or pace later frames. RSS cannot be compared directly with the Worker heap limit. No 1102 was reproduced. Discarded fixture trials included missing finish_reason, mixed protocol mocks and a duplicate fixture reference. Only the corrected three rounds are tabulated. Compression results do not support disabling Token Saver.

## Ranked comparison and proposed Phase 2

Impact estimates are hypotheses. The ~7 ms differences below are observed differences between workloads, not predicted savings.

| Stage | Floway technique | Anyrouter today | Likely effect on 1102 | Est. CPU/memory impact | Port effort | Risk |
|---|---|---|---|---|---|---|
| 1. Affinity | Candidate lookup and explicit affinity metadata | Whole-prefix stringify + SHA on priority ties | High on tied large first turns | Tied case +7.18 ms median, temporary strings and encoded bytes scale with prefix | Medium | Medium, changing tie seed can remap equal peers |
| 2. Stream lifetime | Scalar captures, explicit cancellation, one pull path | Input/context captures, extra slot pipe, uncapped waiter count | High under overlapping long streams | Potentially release ≥920k characters per live parsed fixture sooner, small CPU savings | Medium | Medium, slot leaks or premature release |
| 3. SSE | Rolling timer, single pending read, event-driven encoding | Per-pull timer and layered transforms | High for many small deltas | 240 more deltas cost ~7.17 ms median including client, only part recoverable | Medium | Medium, framing, cancellation, backpressure |
| 4. JSON | Shared body ownership, replayable chunk encoder | Bounded decode/join, Zod, stringify per send | Moderate to high on retries and fragmented uploads | Avoid redundant body-sized allocations where possible. Two-pass encoding can raise CPU | Medium | Medium, Unicode, retries, option transformations |
| 5. Storage and logs | Indexed model reads, hourly aggregates, detached writes | Cached metadata and health, deferred usage batches, minute buckets | Lower direct impact, protects busy dashboards | Low CPU on chat, bounded D1 rows and fewer repeated reads | Small–medium | Low with freshness and exact aggregate tests |
| Keep existing | Raw-key lookup, optional dumps, TCP default, early status | Hashed auth, sanitized errors, native fetch default, first-output fallback | Copying these could increase costs or change contracts | No expected benefit | None | High if copied |

Start with a reproducible benchmark and regressions for admission, actual size, abort, late failures and slow readers. Measure fresh baselines and after each batch, with a separate client, paced outputs, upload consumption, concurrent near-cap bodies, retained heap checks, CPU, peak memory, p95, success and rejection counts. Use local workerd where possible and distinguish host measurements from billed CPU. Run `npm run verify` for each batch. Preserve the existing dirty tree.

1. Bound routing affinity work on large tied prompts. Keep deterministic priority and small-input mapping. A bounded seed can move large conversations between equal peers once. Preserve provider protocol identifiers and mandatory short-key authentication hashing. Avoid repeated provider seed work where identical. No raw auth cache.
2. Extract scalar-only stream callbacks including telemetry. Bound the waiting queue, test release exactly once on every exit and reduce stream wrapping where lifetime guarantees hold.
3. Reuse the idle timer and streamline event parsing under backpressure. Keep terminal validation, native bytes, aliases and first-output gating. No blanket raw relay.
4. Benchmark single-chunk decode and serialization reuse for identical retries. Keep changes only on measured improvement, preserving validation and transformed requests. No new encoder dependency or file storage.
5. Verify bounded queries, cache invalidation, deferred usage ownership, diagnostic-only redaction and overload behavior. Address measured gaps without truncating totals or extending revocation latency.

## Tests and boundaries

Floway Vitest tests include `gateway/data-plane/__tests__/pipelines/common/{early-stream,failover-http,lib/keepalive}_test.ts`, `libs/pipeline/__tests__/stream_test.ts`, `libs/protocols/__tests__/common/{parse-sse,decode-stream,json-encode}_test.ts`, protocol stream and reassembly cases, `libs/translate/__tests__/protocols/streams_test.ts`, catalog, SQL, platform and vendor suites. `.github/workflows/verify.yaml` owns repository checks. No dedicated concurrent near-1 MiB chat benchmark was located. The transport measurements in CHANGELOG are separate.

Anyrouter inventory by file stem. `test/*.test.ts` includes admin, credential-cache, custom-providers, freepi, gateway, model-caps, ported-features, rate-limit, redact and token-saver. `unit/` includes format, responses and traffic. `admin/test/` includes app, logo, traffic and the locally added drawer test. `e2e/admin.spec.ts` uses Playwright. `test-local.ts` exercises the local harness. `npm run verify` currently includes build/i18n, Worker Vitest, unit and admin tests with admin coverage, typecheck, Svelte lint and bundle checks. E2E is separate. This study did not run those suites.

Adapter source review covered the shared fixed HTTPS bearer family (OpenAI, OpenRouter, OpenCode, FortyTwo, MegaSeek, NVIDIA, Numes, PiRouter), AgentRouter, Anthropic x-api-key, FreePi, Antigravity and the custom wrappers. Keep redirect rejection, hop controls, secret redaction and encrypted custom headers. FreePi also gates an impression URL and Antigravity handles token bundles. `src/providers/custom.ts` checks public HTTPS, origin, literal address ranges and reserved headers. Hostname syntax alone cannot establish the ultimate DNS destination. Apply equivalent destination policy on all future discovery, inference and proxy paths including Ollama. No live endpoint testing or provider credential import. Recheck each proposed vendor implementation before adoption.

GitHub Copilot requires checking plan and organization rules for third-party clients and redistribution. ChatGPT requires checking consumer automation and account-sharing conditions separately from API access. Claude.ai requires checking subscription authorization for third-party tools and automated use. A subscription does not establish permission to re-export access. Potential consequences include quota restrictions, session revocation or account suspension. Refresh and session material would require encrypted per-account storage, minimal scope, coordinated refresh and rotation, revocation handling and strict log exclusion. No terms determination or provider authorization is assumed. Each remains a separate opt-in decision.

Floway MIT, copyright (c) 2025 Menci. No Floway implementation or fixtures copied for this study. Any later copied or closely derived file needs a header and full MIT notice in `THIRD_PARTY_NOTICES.md`, with separate provenance checks for vendored material.

## Phase 2 implementation and measurements

Run `node scripts/bench-stream.mjs` at the repository root with installed dependencies and built admin assets. `scripts/stream-load.mjs` uses the same local harness as above with a revised mock that UTF-8 encodes the outgoing upload and pauses for 2 ms every 64 events. Each case runs in a fresh process with six clients, two active large slots, a warmup wave, a paused-stream heap check and 20 waves of six measured requests. Each row below completed 120/120 requests per case without a rejection or retry. The paused check measures the incremental heap after GC with two open responses, then cancels them. It fails above 1 MiB combined on the updated version. Baseline measurements predate this assertion. The harness also tested a separate saturation case with 12 clients, two open streams and ten busy responses.

Figures are process CPU ms/request, peak RSS MiB, completion p95 ms and paused heap delta MiB, respectively. Each row starts from the preceding row's implementation. The initial Phase 1 benchmark uses different pacing and excludes upload encoding, so compare within this table only.

| Revision | Tied priority, 16 deltas | Single target, 256 deltas |
|---|---|---|
| Before | 8.33 / 236.3 / 52.1 / 1.886 | 16.28 / 192.9 / 196.1 / 1.821 |
| 1 Affinity | 7.55 / 241.8 / 39.7 / 1.895 | 11.07 / 236.8 / 196.9 / 1.820 |
| 2 Callback lifetime | 6.38 / 233.6 / 40.5 / 0.118 | 18.23 / 263.0 / 196.7 / 0.044 |
| 3 Rolling timer and fused transform | 7.43 / 237.8 / 39.9 / 0.110 | 9.89 / 203.9 / 195.0 / 0.027 |
| 4 Body decode | 6.91 / 235.3 / 40.9 / 0.103 | 11.72 / 180.3 / 197.2 / 0.028 |
| 5 Admission | 6.51 / 245.3 / 40.4 / 0.099 | 13.41 / 193.6 / 197.4 / 0.026 |
| 6 Dashboard aggregates | 6.38 / 240.8 / 40.5 / 0.102 | 16.01 / 171.5 / 196.4 / 0.030 |
| SSE follow-up, direct reader | 7.95 / 234.3 / 40.4 / 0.086 | 10.28 / 174.4 / 184.9 / -0.007 |

The first three paired repetitions showed inconsistent long-stream CPU and a worse median after batch 6 (10.93 → 14.58 ms). The follow-up removed the last translated parser transform and limits parser input to 16 KiB per feed, even for coalesced frames. The large-slot wrapper still owns final stream release. Small negative heap deltas reflect GC noise. CPU includes local client, validation, encoding and mock SQLite work. RSS includes the full Node process. These figures cannot establish billed CPU, isolate memory or production 1102 resolution. Dashboard reads were assessed separately with SQLite EXPLAIN QUERY PLAN. The recent summary and topology queries use `usage_logs_time`, and the bounded minute window uses the traffic primary key. The benchmark does not exercise dashboard reads.

### Final repetitions and checks

Medians from three original and three final fresh runs per case, 360 completions per cell. The original measurements came from the baseline half of the paired trials. The final measurements were collected after the direct-reader revision.

| Case | CPU ms/request | Peak RSS MiB | p95 ms | Two paused streams, heap MiB |
|---|---|---|---|---|
| Tied | 10.42 → 6.13 | 251.6 → 239.4 | 55.4 → 41.5 | 1.887 → 0.081 |
| Long | 10.93 → 14.19 | 284.6 → 159.5 | 197.7 → 197.1 | 1.820 → ~0 |

The long case showed a **30% higher CPU median** despite reduced peak RSS. CPU ranged from 7.55–16.02 ms before and 8.99–14.98 ms after. Keep the direct reader for backpressure and the lower observed memory footprint. Further work needs Worker CPU profiling with representative event sizes and pacing before claiming CPU savings on long streams. No production telemetry was accessed.

`npm run verify` passed on the baseline, all six batches and the follow-up. Worker tests increased from 123 to 124, unit from 10 to 21, admin stayed at 28. The 68-scenario Node harness passed. Admin coverage stayed at 43.57% statements, 30.67% branches, 44.86% functions and 42.67% lines. The suite does not report Worker coverage. Svelte checks found zero errors or warnings. Both locales have all 523 referenced messages. Admin JS/CSS was unchanged at 332,462 bytes against a 338,459 budget. Wrangler dry-run size changed from 2,146.43 to 2,148.51 KiB raw and 506.01 to 506.63 KiB gzip (+0.62 KiB). No Playwright or live smoke run was performed. Runtime changes were independently implemented with existing dependencies. No copied source or fixture requires a new license notice.

### Changes and tests by batch

1. `src/affinity.ts`, `src/router.ts`, `unit/affinity.test.ts`, `test-local.ts` preserve ordinary prefix bytes and sample oversized prefixes after a 16,384-unit budget. Large equal-priority conversations may move between accounts or share a seed. Unique priorities skip prompt hashing. Short-key auth hashes and adapter-specific conversation IDs remain necessary for compatibility.
2. `src/router.ts`, `src/index.ts`, `src/providers/execute.ts`, `test/stream-lifetime.test.ts` isolate captured request objects from response handlers. A request projection test and the paused-heap check cover the regression. Narrowing the mapper alone left both large prompts reachable through sibling closures.
3. `src/providers/sse.ts`, `unit/stream.test.ts` reuse the heartbeat timer, consume upstream events on demand and cover split UTF-8, CRLF, backpressure, cancellation, deadlines and coalesced frames. The native passthrough keeps its frame checks.
4. `src/api/json.ts`, `unit/body.test.ts` decode one-chunk bodies once without a join, enforce actual byte limits and preserve strict UTF-8 and BOM handling. Retries can change the upstream body, so serialization remains per send. No second encoder or replay cache was added.
5. `src/large-request.ts`, `unit/large-request.test.ts` cap waiting requests at eight per isolate and treat malformed lengths as potentially large. Overflow uses the existing busy response. Tests exercise abort, timeout and FIFO handoff. Existing gateway and harness cases cover auth before admission, streaming and size rejection.
6. `src/admin/store.ts`, `src/admin/traffic.ts`, `unit/telemetry.test.ts` select only the fields needed by bounded aggregate queries and refresh a stale window across a minute boundary. The deferred-write regression verifies 65 rows in three writes. No new storage, dependency or migration. The 7-day grouping remains sensitive to the number of distinct keys and providers. No rows are silently dropped to cap that cardinality.

## Phase 3 feature comparison for approval

Based on the pinned source, including `gateway/data-plane/src/routes.ts`, protocol-specific target stages, `upstreams/{azure,ollama,custom}/runtime/src`, `web/app/src/routes` and `.github/workflows/verify.yaml`. Values and estimates refer to incremental Anyrouter work. Neither vendor connectivity nor production terms were tested.

| Feature | Floway | Anyrouter | Value | Effort | Risk |
|---|---|---|---|---|---|
| Gemini-compatible API | Generate, stream, count, models and native targets | `/v1` and `/v1beta` via Chat, SSE requires `alt=sse` | Medium for native targets | M | M |
| `/v1/responses` | HTTP, compact, WebSocket, optional durable session state | Stateless HTTP, streaming, tools, rejects previous IDs | High for compatibility tests, lower for state | S to XL | High for state |
| `/v1/messages` | Native and translated stages | Native and translated, preserves signed native blocks | High for edge cases | M | M |
| Token counting | Routes Anthropic and Gemini count operations, including translation when supported | Local chars/4 estimates on both | Medium for opt-in upstream counts | M | M, cost and privacy |
| `/v1/models` | Client-specific model views and endpoint information | Scoped list with context, modality, capability, price and tier fields | Medium | S | Low |
| Catalog and capabilities | Versioned SQL refresh, model endpoints, failure backoff | KV discovery, scheduled refresh, defaults unknown to permissive | High for freshness and accurate limits | M | M |
| Azure AI | Resource-specific HTTPS validation, OpenAI v1 and Anthropic URL handling | Generic custom endpoints only | High | M | M |
| Ollama | Optional bearer, compatible chat, native tags/show discovery | Compatible HTTPS via custom account, no native discovery | High | M | M–high |
| Custom HTTP | Per-operation endpoint inference and configuration | OpenAI/Responses and Anthropic compatible, aliases, encrypted headers | High for Gemini targets | M | M–high |
| Cross-format quality | Protocol IR, tool and reasoning state, usage and error codecs, stream fixtures | Chat pivot, streamed tool deltas, public thinking for Messages/Gemini, limited Responses reasoning replay, sanitized errors | High | M | M |
| Routing and fallback | Alias and permission filtering, affinity, candidate retries | Strategies, scoped aliases, DO breakers, pre-output fallback | Low for replacement | L | High |
| Upstreams dashboard | Provider-specific setup, copy/edit, proxy management | Providers, account tests, models, combos, proxy egress | Medium for setup presets | S–M | Low |
| API keys dashboard | Users, permissions, per-key settings and upstream scopes | One-time issuance, model scoping, expiry, revoke and delete | Medium for scope previews | S | Low |
| Agent Setup | Generated client configuration and client-specific views | OpenCode, Cline, Roo Code, Continue, Aider, Codex, Claude snippets | Medium for extra clients and validation | S | Low |
| Deployment | Wrangler template, deployment skill, binding verification, rollback, Docker | Wrangler TOML, npm scripts, CI and local emulation | High for Worker preflight and rollback docs | S | Low |
| Tests and CI | Package Vitest suites, translation fixtures, verification and image workflows | Worker Vitest, Node unit, admin coverage, Playwright, GitHub `verify:full`, local harness | High for cross-format fixture matrix and Worker size budget | S–M | Low |

### Recommended port order

1. Cross-protocol stream and JSON fixture matrix with focused fixes for tool calls, reasoning, usage and errors. Preserve native bytes and sanitized client errors.
2. Catalog freshness and model capability accuracy with refresh backoff and scoped metadata tests.
3. Azure AI API-key adapter and dashboard preset. Restrict hosts to approved Azure HTTPS suffixes, normalize deployment paths, reject redirects, store secrets encrypted and redact diagnostic headers.
4. Ollama compatible chat and bounded native discovery for public HTTPS endpoints only. Floway permits HTTP and private daemons. Anyrouter's URL policy should apply to both discovery and execution, including proxy paths. A private daemon requires separately designed trusted connectivity.
5. Custom Gemini upstream support using explicit endpoints, existing credential storage and validation. An upstream counting mode would need separate opt-in to send prompts to a provider.
6. Dashboard provider presets, key scope preview and validated Agent Setup snippets using the existing Svelte components and EN/ID messages.
7. Worker deployment preflight, documented rollback and CI gzip budget. Keep Docker, durable Responses history, OAuth/session providers and routing replacement deferred. No automatic fastest/free combos.

### Manual checks for rollout

- [ ] Run 1, 2, 6 and 12 concurrent near-cap prompts, including slow readers, disconnects, unknown lengths and over-limit input. Inspect busy responses and slot recovery. Check invocation outcomes separately for CPU and memory.
- [ ] Exercise Chat, Responses, Messages and Gemini in stream and JSON modes, both count endpoints, embeddings, images and scoped model listing.
- [ ] Check fragmented tool arguments, usage, reasoning, native signatures, fallback before output and error termination after output.
- [ ] Test a public HTTPS custom upstream and, once implemented, Ollama discovery and chat. Check credential masking and redirect refusal.
- [ ] Issue, scope, use, revoke and delete a disposable router key. Validate each Agent Setup snippet with a test model.
- [ ] After deployment approval, record the previous version, smoke test immediately, roll back on smoke failure and monitor 1102 outcomes for 24 hours.
