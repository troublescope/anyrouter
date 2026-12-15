import { afterEach, expect, it, vi } from "vitest";
import { traffic } from "../src/admin/traffic";
import { enqueueUsageLog } from "../src/usage";
import { chart } from "../admin/src/traffic";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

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

it.each(["1h", "24h", "7d"] as const)("returns integer terminal buckets with D1-style REAL bindings for %s", async range => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    for (const file of readdirSync("migrations").filter(name => name.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync(join("migrations", file), "utf8"));
    }
    const now = Math.floor(Date.now() / 60_000) * 60;
    const [size, minutes] = range === "1h" ? [30, 2] : range === "24h" ? [48, 30] : [168, 60];
    const startMinute = Math.floor(now / 60) + 1 - size * minutes;
    sqlite.prepare(`INSERT INTO usage_logs (request_id,requested_model,http_status,error_code,streamed,latency_ms,attempts,created_at)
      VALUES ('terminal-' || ?, 'test', 503, 'upstream_timeout', 0, 10, '[]', ?)`)
      .run(range, (startMinute + Math.floor(size * minutes / 2) + 1 / 2) * 60);
    const db = {
      prepare(sql: string) {
        const normalized = sql.replace(/\?(\d+)/g, "CAST(?$1 AS REAL)");
        return { sql: normalized, params: [], bind(...params: unknown[]) { return { sql: normalized, params }; } };
      },
      async batch(statements: { sql: string; params: unknown[] }[]) {
        return statements.map(({ sql, params }) => ({ results: sqlite.prepare(sql).all(...params) }));
      },
    } as unknown as D1Database;
    const result = await traffic(db, range);
    const terminal = result.rows.find(row => row.providerId === "@router");
    expect(terminal).toBeDefined();
    expect(Number.isInteger(terminal?.bucket)).toBe(true);
    expect(terminal?.bucket).toBeGreaterThanOrEqual(0);
    expect(terminal?.bucket).toBeLessThan(size);
  } finally { sqlite.close(); }
});

it("renders sanitized production traffic contract fixtures for every range", () => {
  const saved = JSON.parse(readFileSync(join("unit/fixtures", "traffic-production.json"), "utf8")) as Record<string, {
    start: number; step: number; size: number;
    rows: { bucket: number; keyId: string; providerId: string; [key: string]: unknown }[];
    logs: Record<string, unknown>[];
    events: never[];
  }>;
  for (const range of ["1h", "24h", "7d"]) {
    const snapshot = saved[range]!;
    const fixture = {
      ...snapshot,
      rows: snapshot.rows.map(row => ({ ...row, bucket: Math.trunc(row.bucket) })),
    };
    expect(fixture.rows.every(row => Number.isInteger(row.bucket) && row.bucket >= 0 && row.bucket < fixture.size)).toBe(true);
    expect(chart(fixture as never, null, "status").summary.count).toBeGreaterThan(0);
    expect(JSON.stringify(fixture)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|Bearer |sk-[A-Za-z0-9]/i);
  }
});

it("handles empty traffic and a large, valid terminal-row payload", () => {
  const empty = { start: 0, step: 120, size: 30, rows: [], logs: [], events: [] };
  expect(chart(empty, null, "status").summary.count).toBe(0);
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    bucket: i % 168, keyId: "fixture-key", providerId: i % 2 ? "@router" : "fixture-provider", final: 1,
    count: 1, errors: i % 2, latency: 10, providerLatency: 10, cost: 0, priced: 0, saved: 0,
  }));
  expect(chart({ ...empty, size: 168, rows }, null, "status").summary.count).toBe(10_000);
});
