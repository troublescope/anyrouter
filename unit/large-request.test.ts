import { afterEach, expect, it, vi } from "vitest";
import { acquireLargeSlot, isLargeRequest, largeSlotInFlight, releaseLargeSlot, resetLargeSlotsForTests } from "../src/large-request";

afterEach(() => { resetLargeSlotsForTests(); vi.useRealTimers(); });

it("rejects queue overflow immediately and hands a released slot to one live waiter", async () => {
  vi.useFakeTimers();
  const env = { LARGE_REQ_SLOTS: "1" };
  expect(await acquireLargeSlot(env)).toBe(true);
  const aborter = new AbortController();
  const first = acquireLargeSlot(env, aborter.signal);
  const waiting = Array.from({ length: 7 }, () => acquireLargeSlot(env));
  expect(await acquireLargeSlot(env)).toBe(false);
  expect(vi.getTimerCount()).toBe(8);
  aborter.abort();
  expect(await first).toBe(false);
  waiting.push(acquireLargeSlot(env));
  releaseLargeSlot();
  expect(await waiting.shift()).toBe(true);
  await vi.advanceTimersByTimeAsync(301);
  expect(await Promise.all(waiting)).toEqual(Array(7).fill(false));
  expect(largeSlotInFlight()).toBe(1);
  releaseLargeSlot();
  expect(largeSlotInFlight()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("treats missing or invalid lengths as potentially large", () => {
  for (const length of [null, "invalid", "-1", "", "262144"]) {
    const request = new Request("https://test.invalid", { method: "POST", headers: length === null ? {} : { "content-length": length } });
    expect(isLargeRequest(request)).toBe(true);
  }
});
