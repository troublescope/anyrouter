# Router failure rollout — 0023

## Rehearse in staging

- [ ] Use an isolated Worker, D1, KV, cooldown namespace and mock upstream. Confirm the binding IDs before applying anything. Keep the existing credential encryption key for each environment.
- [ ] Start on the old build and schema through 0022. Save sample request IDs, traffic totals and the current Worker version. Verify D1 recovery is available.
- [ ] Apply 0023 while the old Worker is serving. Check both nullable columns and partial indexes. Send a successful request and a failure; verify old logs and minute totals still update once per request.
- [ ] Deploy the new Worker and matching admin assets. Check old rows with NULL reason/target, new router failures with empty attempts, and real attempts with stream metrics. Confirm no prompts or credentials appear in these diagnostics.
- [ ] Perform the manual checks below. Compare mock call counts with recorded attempts. Check Worker errors, D1 query latency and writes. Exercise the rollback and read new rows with the old admin.

## Manual checks

Use one test key and one mock account per case, with no fallback unless specified. Inspect the latest expanded log. Select the connection for sent requests or open Router rejections for unsent requests. Select a reason and verify that the tiles, chart and recent log reflect that selection. Clear the chip before the next case.

The authenticated `GET /admin/api/operations` endpoint reports cumulative counters for the responding Worker isolate. KV reads count keys, including each key in a bulk read. A batched Durable Object RPC counts once. Dispatched calls include rejected promises. A cached snapshot adds no RPC. Admin calls themselves use KV. Isolates can restart and successive requests can reach different isolates. Use Cloudflare analytics for account totals.

1. **Full cooldown:** on a fresh account return five HTTP 503s, then delay the next success. Send several parallel requests during the short cooldown. Expect one solid override attempt, `Cooldown override` in its log, and no duplicate upstream calls. Others should appear under `No provider available` with target and cooldown/probe reason. Check Providers shows cooldown until recovery. Repeat with another eligible account: a busy first probe must allow the second account. A remaining soft hold over 30 seconds must not be overridden with default settings.
2. **Retry-After:** return 429 with `Retry-After: 15`. The first attempt has a solid upstream line, provider rate-limit reason and cooldown. Repeat immediately and expect no upstream call, a router rejection, the cooldown reason in log and popover, and no additional provider failure. Retry after expiry.
3. **Credential rejection:** return 403. Check a solid upstream line, attempt 403, credential reason and Providers countdown. The next request should appear in the strip without a new provider error. Cancel Retry now and verify the hold remains. Switch the mock to success, confirm Retry now, then send another request. Independent retry deadlines must survive.
4. **Client disconnect:** stream one valid chunk, pause, then cancel the client reader. Check a real provider line, client cancellation reason in the popover, Client 499, `client_abort`, positive bytes and duration. No new provider cooldown or Failing/Slow badge. Separately close the mock without a finish event: expect upstream `premature_eof` and no replay of committed output.
5. **Router limit:** set staging RATE_LIMIT_RPM to 1. Use a fresh key twice in one fixed window. Check the strip for the second request, router 429 reason in log and popover, zero attempts, unchanged provider health and higher overall/router errors. Restore the staging setting.

6. **Streaming:** with two accounts, send invalid SSE before the first frame. Check that only the second account's response reaches the client and both attempts appear. Repeat after a text frame and check there is no replay. On a fresh single-target route repeat incomplete streams five times; expect Degraded, no automatic hold. A plain text chat ending in [DONE] without a finish reason should synthesize stop; a finish reason followed by clean EOF should synthesize [DONE]. Both should log a warning subtype and success.

## Production order and rollback

After approval, record the live Worker version and D1 recovery point. Check pending migrations and confirm only the reviewed migration is pending. Run `npx wrangler d1 migrations apply DB --remote`, verify old-code writes and admin reads, then `npm run deploy`. Stop before deploy if either migration or smoke checks fail. The new code requires the migrated schema.

If errors or missing telemetry appear, roll the Worker and assets back to the recorded version. Leave 0023 in place: the old writer names its columns and ignores the additions. Verify requests, logs, aggregates and credentials again. Do not drop columns or restore D1 for a code-only rollback. If data itself is damaged, pause writes, preserve post-migration records, and assess D1 recovery separately before restoring.

## First 24 hours

Run `npm run monitor:router` for a rolling 24-hour baseline before deployment. Record the deploy timestamp in UTC. Run `npm run monitor:router -- 2026-12-15T12:00:00Z` replacing the example with that timestamp, at smoke test, 15 minutes, 1h, 6h, 12h and 24h. The read-only reports cover that fixed 24-hour interval up to the latest available record. Compare hourly and overall failure percentages, no_provider, incomplete streams by model/subtype, warning and recovered attempts, and override success/failure totals. Error rate includes 499; inspect client aborts separately. Correlate regressions with Worker invocation errors. Old attempts lack subtypes. Monitor D1 and Durable Object request/row limits separately in Cloudflare.

For stream investigations, correlate request IDs and UTC timestamps with Workers Logs invocation outcomes, CPU time and 1102 resource errors. A killed isolate may never run the finish callback. `requestBytes` measures serialized upstream JSON; `estimatedPromptTokens` is a routing estimate. `bytesStreamed` measures enqueued output frames, excluding keepalives and generated error frames, not confirmed client receipt. Duration runs from provider send to attempt completion.
