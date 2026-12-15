import { afterEach, expect, it, vi } from "vitest";
import { traffic } from "../src/admin/traffic";
import { enqueueUsageLog } from "../src/usage";

afterEach(() => vi.useRealTimers());

it("expires traffic aggregates when the window moves even inside the cache TTL", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:58Z"));
  const batch = vi.fn(async () => [{ results: [] }, { results: [] }, { results: [{seq:0}] }]);
  const db = { prepare: () => ({ bind: vi.fn() }), batch } as unknown as D1Database;
  const first = await traffic(db, "7d");
  expect(first.cursor).toBe(0);
  expect(await traffic(db, "7d")).toBe(first);
  await vi.advanceTimersByTimeAsync(2000);
  expect((await traffic(db, "7d")).start).toBe(first.start + 60);
  expect(batch).toHaveBeenCalledTimes(2);
});

it("defers usage writes and preserves every row across full and partial batches", async () => {
  vi.useFakeTimers();
  const writes: { requestId: string }[][] = [];
  const db = { prepare: () => ({ bind: (json: string) => ({ run: () => writes.push(JSON.parse(json)) }) }) } as unknown as D1Database;
  const tasks: Promise<unknown>[] = [];
  const ids = Array.from({ length: 65 }, (_, i) => String(i));
  for (const requestId of ids) enqueueUsageLog(db, {
    requestId, routerKeyId: null, requestedModel: "test", accountId: null, upstreamModel: null,
    provider: null, streamed: true, latencyMs: 5, httpStatus: 200, errorCode: null,
    promptTokens: null, completionTokens: null, cachedTokens: null, costUsdMicros: null,
  }, task => tasks.push(task));
  expect(tasks).toHaveLength(3);
  expect(writes).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(25);
  await Promise.all(tasks);
  expect(writes.map(batch => batch.length)).toEqual([32, 32, 1]);
  expect(writes.flat().map(row => row.requestId)).toEqual(ids);
});
