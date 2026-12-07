import { EventSourceParserStream } from "eventsource-parser/stream";
import { errorBody } from "../api/errors";
import { UpstreamError } from "./types";
import type { EventMapper, StreamPacket } from "./types";

const encoder = new TextEncoder();
const MAX_SSE_BUFFER = 1024 * 1024;

export async function normalizeStream(
  body: ReadableStream<Uint8Array>,
  mapEvent: EventMapper,
  clientSignal: AbortSignal,
  onFailure: (error: unknown) => Promise<UpstreamError>,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: MAX_SSE_BUFFER })).getReader();
  let released = false;
  let cancelled = false;

  async function release() {
    if (released) return;
    released = true;
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  async function readPacket(): Promise<StreamPacket> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new UpstreamError(); // EOF alone is not a successful completion.
      const packet = mapEvent(value);
      if (packet) return packet;
    }
  }

  let first: StreamPacket | undefined;
  try {
    first = await readPacket();
    if (!first.chunks.length) throw new UpstreamError();
  } catch (error) {
    await release();
    throw error;
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const packet = first ?? await readPacket();
        first = undefined;
        if (cancelled) return;
        const data = packet.chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
        controller.enqueue(encoder.encode(data + (packet.done ? "data: [DONE]\n\n" : "")));
        if (packet.done) {
          controller.close();
          await release();
        }
      } catch (error) {
        // A committed stream cannot switch providers without duplicating text or tool calls.
        if (!cancelled && !clientSignal.aborted) {
          const failure = await onFailure(error);
          if (!cancelled) {
            const payload = errorBody(failure.status, "stream_incomplete", "Upstream stream ended before completion");
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          }
        }
        if (!cancelled) controller.close();
        await release();
      }
    },
    cancel() {
      cancelled = true;
      return release();
    },
  }, { highWaterMark: 0 });
}
