import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialCache } from "../src/credentials";

afterEach(() => vi.useRealTimers());

describe("credential cache", () => {
  it("evicts after 5 seconds without another lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const cache = new CredentialCache<string>();
    cache.set("fixture", "value");
    const generation = cache.generation;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(cache.get("fixture")).toBe("value");
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.generation).not.toBe(generation);
    expect(cache.get("fixture")).toBeUndefined();
  });

  it("invalidates immediately without the old timer clearing a replacement", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const cache = new CredentialCache<string>();
    cache.set("fixture", "old");
    await vi.advanceTimersByTimeAsync(1_000);
    cache.clear();
    expect(cache.get("fixture")).toBeUndefined();
    cache.set("fixture", "replacement");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(cache.get("fixture")).toBe("replacement");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.get("fixture")).toBeUndefined();
  });
});
