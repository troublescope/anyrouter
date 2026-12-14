import { expect, it, vi } from "vitest";
import { BodyLimitError, readJson, readText } from "../src/api/json";

it("counts actual bytes and cancels the producer on an overflowing chunk", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(65536)); }, cancel,
  });
  await expect(readJson(body, 1024 * 1024)).rejects.toThrow(BodyLimitError);
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it("accepts the exact byte limit with BOM and split UTF-8 and rejects truncated characters", async () => {
  const bytes = new TextEncoder().encode('\ufeff{"value":"🌍"}');
  for (const width of [1, 4, bytes.length]) {
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.subarray(i, i + width));
      controller.close();
    } });
    await expect(readJson(body, bytes.length)).resolves.toEqual({ value: "🌍" });
  }
  await expect(readText(new Response(Uint8Array.of(0xf0)).body, 1)).rejects.toThrow();
});
