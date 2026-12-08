import { describe, expect, it } from "vitest";
import type { KvLike } from "../src/rate-limit";
import {
  ADMIN_MAX_FAILED_ATTEMPTS,
  adminAuthLockedUntil,
  apiKeyRateLimitPerMinute,
  checkFixedWindow,
  clearAdminAuthFailures,
  recordAdminAuthFailure,
} from "../src/rate-limit";

class FakeKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

describe("checkFixedWindow", () => {
  it("allows up to the limit then denies within the window", async () => {
    const kv = new FakeKv();
    expect((await checkFixedWindow(kv, "apikey:k1", 2)).allowed).toBe(true);
    expect((await checkFixedWindow(kv, "apikey:k1", 2)).allowed).toBe(true);
    const denied = await checkFixedWindow(kv, "apikey:k1", 2);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("keeps buckets independent", async () => {
    const kv = new FakeKv();
    await checkFixedWindow(kv, "apikey:k1", 1);
    expect((await checkFixedWindow(kv, "apikey:k1", 1)).allowed).toBe(false);
    expect((await checkFixedWindow(kv, "apikey:k2", 1)).allowed).toBe(true);
  });

  it("parses the RATE_LIMIT_RPM override and falls back to the default", () => {
    expect(apiKeyRateLimitPerMinute({ RATE_LIMIT_RPM: "42" })).toBe(42);
    expect(apiKeyRateLimitPerMinute({ RATE_LIMIT_RPM: "nope" })).toBe(apiKeyRateLimitPerMinute(undefined));
    expect(apiKeyRateLimitPerMinute(undefined)).toBeGreaterThan(0);
  });
});

describe("admin auth lockout", () => {
  it("locks after repeated failures and clears on success", async () => {
    const kv = new FakeKv();
    const ip = "203.0.113.10";
    expect(await adminAuthLockedUntil(kv, ip)).toBe(0);
    for (let i = 0; i < ADMIN_MAX_FAILED_ATTEMPTS - 1; i++) {
      await recordAdminAuthFailure(kv, ip);
      expect(await adminAuthLockedUntil(kv, ip)).toBe(0);
    }
    await recordAdminAuthFailure(kv, ip);
    expect(await adminAuthLockedUntil(kv, ip)).toBeGreaterThan(Date.now());
    await clearAdminAuthFailures(kv, ip);
    expect(await adminAuthLockedUntil(kv, ip)).toBe(0);
  });

  it("tracks clients independently and sanitizes odd IPs into a bucket", async () => {
    const kv = new FakeKv();
    for (let i = 0; i < ADMIN_MAX_FAILED_ATTEMPTS; i++) await recordAdminAuthFailure(kv, "weird ip/with slash");
    expect(await adminAuthLockedUntil(kv, "weird ip/with slash")).toBeGreaterThan(Date.now());
    expect(await adminAuthLockedUntil(kv, "198.51.100.1")).toBe(0);
  });
});
