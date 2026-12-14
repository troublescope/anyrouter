import { afterEach, expect, it, vi } from "vitest";
import { normalizeStream } from "../src/providers/sse";
import { UpstreamError } from "../src/providers/types";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("preserves order across coalesced frames and UTF-8 boundaries", async () => {
  const abort = new AbortController();
  const frames = Array.from({ length: 3000 }, (_, i) => `${i}🌍`);
  const bytes = new TextEncoder().encode(frames.map(value => `data: ${value}\n\n`).join("") + "data: [DONE]\n\n");
  const seen: string[] = [];
  const stream = await normalizeStream(new Response(bytes).body!, event => {
    seen.push(event.data);
    return { chunks: [{ text: event.data }], terminal: event.data === frames.at(-1) };
  }, { signal: abort.signal, clientSignal: abort.signal, includeUsage: false, onFailure: () => new UpstreamError() });
  expect(seen).toHaveLength(1);
  expect(await new Response(stream).text()).toMatch(/data: \[DONE\]\n\n$/);
  expect(seen).toEqual(frames);
});

it("cancels the upstream when the start deadline aborts a pending read", async () => {
  const deadline = new AbortController();
  const cancel = vi.fn();
  const pending = normalizeStream(new ReadableStream<Uint8Array>({ cancel }), () => undefined, {
    signal: deadline.signal, clientSignal: new AbortController().signal, includeUsage: false, onFailure: () => new UpstreamError(),
  });
  deadline.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledOnce();
});

it("decodes split UTF-8, reuses a heartbeat deadline, and cancels a pending read", async () => {
  vi.useFakeTimers();
  const timers = vi.spyOn(globalThis, "setTimeout");
  const abort = new AbortController();
  const cancel = vi.fn();
  const finish = vi.fn();
  const source = new ReadableStream<Uint8Array>({ start(c) {
    for (const byte of new TextEncoder().encode("data: é\r\n\r\ndata: b\n\ndata: c\n\n")) c.enqueue(Uint8Array.of(byte));
  }, cancel });
  const stream = await normalizeStream(source, event => ({ chunks: [{ text: event.data }] }), {
    signal: abort.signal, clientSignal: abort.signal, keepAliveMs: 100, includeUsage: false,
    onFailure: () => new UpstreamError(), onFinish: finish,
  });
  const reader = stream.getReader();
  for (const text of ["é", "b", "c"]) expect(new TextDecoder().decode((await reader.read()).value)).toContain(text);
  expect(timers).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(vi.getTimerCount()).toBe(0);
  const pending = reader.read();
  await vi.advanceTimersByTimeAsync(101);
  expect(new TextDecoder().decode((await pending).value)).toBe(": keep-alive\n\n");
  await reader.cancel();
  expect(cancel).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
