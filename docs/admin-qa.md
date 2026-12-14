# Admin QA and rollout

## Review batches

| Batch | Files | Scope |
| --- | --- | --- |
| Test infrastructure | `package*.json`, `vitest*.ts`, `playwright.config.ts`, `scripts/check-*.mjs`, `.github/workflows/test.yml`, `.gitattributes`, `.gitignore`, `admin/test/`, `unit/`, `e2e/` | Windows paths, LF bootstrap, dictionary checks, fixtures, coverage, browser screenshots, CI artifacts and bundle limit |
| Upstream protocol | `src/providers/{responses,agentrouter,custom,execute}.ts`, `src/router.ts`, `src/admin/{contracts,schema,routes}.ts`, `test/custom-providers.test.ts`, `admin/src/CustomProviderForm.svelte` | Shared translator, account preference, retry and admin probe |
| Telemetry | `src/usage.ts`, `src/admin/store.ts`, `migrations/0019*`, `migrations/0020*` | Endpoint detail, bounded aggregates, daily and lifetime savings |
| Shell | `admin/src/{App,PageBar,Modal,Drawer,Toast,Skeleton,CommandPalette}.svelte`, `styles.css`, `messages/{en,id}.json` | Navigation, focus, contrast, localization, loading and retry |
| Overview and providers | `admin/src/{Dashboard,RangeSwitch,StatTile,FilterBar,StepChecklist,StatusDot,StatusBadge,EmptyState,ProvidersPage,AccountModal}.svelte`, `health.ts`, `api.ts` | Request trace, provider health and probe feedback |
| Configuration | `admin/src/{ModelsPage,CombosPage,KeysPage,AgentSetupPage,CopyChip,WebFetchPage,ConfirmDialog,OverflowMenu,TokenSaverPage}.svelte` | Routes, key management, client configuration, Skills and feature settings |
| Traffic | `admin/src/{Traffic,ConnectionFlow}.svelte`, `admin/src/{traffic,connection-flow}.ts`, `src/admin/traffic.ts`, `src/{router,usage,passthrough,account-cooldown}.ts`, `migrations/0021*` | Connection flow, chart, attempt logging, stream hints and minute aggregates |
| Branding | `admin/src/Logo.svelte`, `admin/public/`, `admin/index.html`, `scripts/generate-icons.mjs` | Theme-aware wordmark and icons. Run `node scripts/generate-icons.mjs` to regenerate PNGs. |

## Findings by page

P1 identifies a blocked workflow or an unintended destructive action. P2 identifies a usability or correctness issue. P3 covers clarity and polish. Entries below describe fixes.

| Page | P1 | P2 | P3 |
| --- | --- | --- | --- |
| Shell | Mobile navigation available through a modal drawer | Stop background refresh on configuration pages and honor initial retry delays | Compact tablet shortcut, per-page title, safe areas and motion preferences |
| Overview | Unify the tiles, chart, diagram and log summary on the selected range | Two-line logs, keyboard trace, unknown measurements and per-provider latency | Interactive connections, chart grid and segmented controls |
| Providers | Sewaan Chat rejection now switches to Responses and retries once | Reload detected protocol after testing, keep stale probes from overriding newer usage | Responses badge and expandable diagnostic |
| Models | — | Copy feedback follows clipboard result, capability and text filters work together | Localized chips and explicit refresh |
| Routes | — | Preserve strategy during reorder and report save errors | Traffic loads on intersection, route terminology in the UI |
| Router keys | — | Tested model scope, revoke confirmation and one-time secret handling | Shared page bar and mobile action sizing |
| Agents and Skills | Copy the selected install command | Correct outdated Responses and Messages instructions, expose copyable paths | Localized setup steps |
| WebFetch | Require confirmation for a single deletion | Count only stored keys when clearing | Group bulk removal in the overflow menu |
| Token Saver | — | Preserve daily and lifetime savings outside the request window | Savings caption and labeled switch |

## Reproduction and limits

Run `npm ci`, `npx playwright install chromium --only-shell`, then `npm run verify:full`. The Chromium tests use a built admin bundle and synthetic API fixtures. The matrix covers 360, 390, 768 and 1280 CSS pixels in English and Indonesian, light and dark. Screenshots in `test-results/admin-<width>-<theme>-<locale>/` are numbered 0 through 7 in navigation order. CI archives screenshots and V8 coverage. The screenshots support visual review. Automated assertions check geometry, accessibility, locale, theme and raw keys without pixel comparisons.

Apply migrations 0019 through 0021 before deploying the new Worker. Migration 0020 backfills savings from existing logs and maintains two counters per positive-savings insert. The legacy config summary uses the newest 10,000 rows, provider metrics use 1,000 rows and topology uses up to 1,000 rows in the last minute. Each isolate can reuse these aggregates for 15 seconds. Savings use indexed lookups.

Migration 0021 backfills the past week and records minute totals for each observed key and provider. Historical rows only identify the final provider. `/admin/api/traffic?range=1h` also accepts `24h` and `7d`. The ranges end at the end of the current minute and use 30, 48 and 42 buckets respectively. Overview derives its tiles, diagram, chart and log summary from those buckets. The same batch fetches up to 20 recent log entries in the range. Log search and error filters apply to those entries. The UI polls every 15 seconds while visible. Dots represent newly observed completions from the latest 20 events. Initial load and resume establish a baseline without replaying old events.

For a request that fails on X and succeeds on Y, the overall and key views count one success with end-to-end latency. The provider views count the individual outcomes with per-target latency. The log keeps the final client status when filtered by either target. Calls within a single target, including protocol negotiation, are grouped together. The chart queries only the selected time range. Old aggregate rows remain stored pending a retention decision.

The four busiest keys and accounts appear individually. Selecting an item from the overflow pill promotes it into the diagram. Thin curves connect the pills. Select a line to see its count, errors and latency. A dashed line shows an open stream. Failed attempts flash the provider outline. The screen-reader list includes each underlying connection.

Local verification passed 123 Worker, 10 unit, 21 component and 26 browser tests. Admin statement coverage rose from 14.29% to 40.16%, branches from 8.74% to 27.63%, functions from 13.55% to 41.07% and lines from 14.69% to 39.20%. JS and CSS rose from 307,690 to 322,535 bytes (+4.82%). Header screenshots cover 390px and 1280px in both themes. The light wordmark uses the specified green under the WCAG 1.4.3 logotype exception.

The first output frame and completion signal update a separate, transient `traffic-streams-v1` instance of the existing Durable Object class. It keeps up to 20 active stream hints in memory for at most five minutes. Eviction can clear these hints. A stream that starts and finishes between polls can show a completion dot without a trail. Open streams never increment completed totals.

## Manual checklist and follow-up

- [ ] On staging, compare the backfilled savings counters with the existing usage log sums. Measure D1 read and write costs under expected traffic. Consider incremental traffic summaries if the rolling query is still expensive.
- [ ] Use a real Sewaan account to check the upstream wording, a Chat request, a streamed Messages tool call and the persisted badge after a reload. The automated fixture uses the reported wording.
- [ ] Check an actual Codex CLI and Claude Code session with a tool-capable route. Responses history is stateless. Clients must resend prior input.
- [ ] Check iOS Safari and Android touch scrolling, keyboard opening, safe areas, screen reader announcements and focus return. Chromium emulation covers layout and keyboard behavior only.
- [ ] Review long account labels and large catalogs on the deployed hostname, then check both shell installation commands in a disposable project.
