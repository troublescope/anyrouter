import type { StreamOutput } from "../api/chat-output";
import { createParser } from "eventsource-parser";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { UpstreamError } from "./types";
import type { EventMapper, NativeFrameInspector, UpstreamUsage } from "./types";

const encoder = new TextEncoder();
const MAX_SSE_BUFFER = 1024 * 1024;
const DEFAULT_KEEP_ALIVE_MS = 15_000;
export const STREAM_INCOMPLETE = "stream_incomplete";
export const STREAM_INCOMPLETE_MESSAGE = "upstream stream ended early";
export const INCOMPLETE_FRAME = `data: ${JSON.stringify({
  error: { message: STREAM_INCOMPLETE_MESSAGE, type: STREAM_INCOMPLETE, code: STREAM_INCOMPLETE },
})}\n\n`;

// A premature end before any output can still fall back to another provider.
export class StreamIncompleteError extends UpstreamError {
  constructor(readonly usage: UpstreamUsage | undefined) { super(); }
}

export function sseResponse(body: ReadableStream<Uint8Array> | string): Response {
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" },
  });
}

interface StreamOptions {
  signal: AbortSignal;
  clientSignal: AbortSignal;
  includeUsage: boolean;
  keepAliveMs?: number;
  output?: StreamOutput;
  onFailure: (error: unknown) => UpstreamError;
  onFinish?: (usage: UpstreamUsage | undefined, failure?: UpstreamError) => void;
}

interface WirePacket { data?: string | Uint8Array; done?: boolean }

async function relay(
  read: () => Promise<WirePacket>,
  release: () => Promise<void>,
  options: StreamOptions,
  lastActivity: () => number,
  finish: (failure?: UpstreamError) => void,
  canPing = () => true,
): Promise<ReadableStream<Uint8Array>> {
  let first: WirePacket | undefined;
  try {
    first = await read();
    if (!first.data) throw new StreamIncompleteError(undefined);
  } catch (error) {
    await release();
    throw error;
  }

  const { clientSignal, output } = options;
  const interval = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const keepAliveMs = Number.isInteger(interval) && interval > 0 && interval <= 0x7fffffff
    ? interval : DEFAULT_KEEP_ALIVE_MS;
  const heartbeat = encoder.encode(output?.keepAlive ?? ": keep-alive\n\n");
  let stopped = false;
  let keepAlive: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void;

  function clearKeepAlive() {
    if (keepAlive !== undefined) clearTimeout(keepAlive);
    keepAlive = undefined;
  }

  async function close(failure?: UpstreamError) {
    if (stopped) return;
    stopped = true;
    first = undefined;
    clearKeepAlive();
    clientSignal.removeEventListener("abort", abort);
    try { finish(failure); }
    finally { await release(); }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        controller.close();
        void close(new UpstreamError(499));
      };
      if (clientSignal.aborted) abort();
      else clientSignal.addEventListener("abort", abort, { once: true });
    },
    async pull(controller) {
      try {
        if (!first) {
          // Never let a keep-alive commit a response that could still fall back.
          const pulledAt = Date.now();
          function tick() {
            const remaining = keepAliveMs - (Date.now() - Math.max(pulledAt, lastActivity()));
            if (remaining <= 0 && canPing() && (controller.desiredSize ?? -1) >= 0) controller.enqueue(heartbeat);
            keepAlive = setTimeout(tick, remaining > 0 ? remaining : keepAliveMs);
          }
          keepAlive = setTimeout(tick, keepAliveMs);
        }
        const packet = first ?? await read();
        first = undefined;
        clearKeepAlive();
        if (stopped) return;
        if (packet.data) controller.enqueue(typeof packet.data === "string" ? encoder.encode(packet.data) : packet.data);
        if (packet.done) {
          controller.close();
          await close();
        }
      } catch (error) {
        clearKeepAlive();
        if (stopped) return;
        const failure = options.onFailure(error);
        // A committed stream cannot switch providers without duplicating output.
        const frame = output?.error(failure) ?? INCOMPLETE_FRAME;
        controller.enqueue(encoder.encode(canPing() ? frame : `\n\n${frame}`));
        controller.close();
        await close(failure);
      }
    },
    cancel() {
      return close(new UpstreamError(499));
    },
  }, { highWaterMark: 0 });
}

async function releaseReader<T>(reader: ReadableStreamDefaultReader<T>) {
  await reader.cancel().catch(() => undefined);
  reader.releaseLock();
}

export function normalizeStream(body: ReadableStream<Uint8Array>, mapEvent: EventMapper, options: StreamOptions) {
  let lastActivity = Date.now();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const reader = body.pipeThrough(new TransformStream<Uint8Array, string>({
    transform(bytes, controller) {
      if (bytes.byteLength) lastActivity = Date.now();
      controller.enqueue(decoder.decode(bytes, { stream: true }));
    },
    flush(controller) {
      const tail = decoder.decode();
      if (tail) controller.enqueue(tail);
    },
  }), { signal: options.signal }).pipeThrough(new EventSourceParserStream({ maxBufferSize: MAX_SSE_BUFFER })).getReader();
  const { includeUsage, output } = options;
  let lastUsage: UpstreamUsage | undefined;
  let terminal = false;
  let started = false;
  let envelope: Record<string, unknown> | undefined;

  function complete(data = ""): WirePacket {
    if (!terminal || !started) throw new StreamIncompleteError(lastUsage);
    if (output) return { data: data + output.finish(lastUsage), done: true };
    if (envelope && lastUsage) data += `data: ${JSON.stringify({ ...envelope, choices: [], usage: lastUsage })}\n\n`;
    return { data: `${data}data: [DONE]\n\n`, done: true };
  }

  async function read(): Promise<WirePacket> {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || value.data === "[DONE]") return complete();
      const packet = mapEvent(value);
      if (!packet) continue;
      if (packet.usage) lastUsage = { ...lastUsage, ...packet.usage };
      if (packet.terminal) terminal = true;
      if (packet.done && !terminal) throw new StreamIncompleteError(lastUsage);
      let data = "";
      for (const chunk of packet.chunks) {
        if (output) {
          data += output.chunk(chunk, lastUsage);
        } else {
          if (includeUsage) {
            const { id, object, created, model } = chunk;
            envelope = { id, object, created, model };
          }
          data += `data: ${JSON.stringify(includeUsage ? { ...chunk, usage: null } : chunk)}\n\n`;
        }
      }
      started ||= Boolean(data);
      if (packet.done) return complete(data);
      if (data) return { data };
    }
  }
  return relay(read, () => releaseReader(reader), options, () => lastActivity,
    (failure) => options.onFinish?.(lastUsage, failure));
}

/** Inspect complete frames from custom endpoints before committing or forwarding them. */
function inspectedPassthrough(body: ReadableStream<Uint8Array>, options: StreamOptions, inspect: NativeFrameInspector) {
  const reader = body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true, ignoreBOM: true }), { signal: options.signal }).getReader();
  const lineEnd = /\r\n|[\r\n]/g;
  let buffer = "", prelude = "";
  let lineStart = 0, offset = 0;
  let ready = false, started = false, terminal = false, eof = false;
  let usage: UpstreamUsage | undefined;
  let lastActivity = Date.now();
  const parser = createParser({ maxBufferSize: MAX_SSE_BUFFER, onEvent(event) {
    const packet = inspect(event);
    if (!packet) return;
    ready = true;
    terminal ||= packet.terminal === true;
    if (packet.usage) usage = { ...usage, ...packet.usage };
  } });
  return relay(async () => {
    for (;;) {
      lineEnd.lastIndex = offset;
      const end = lineEnd.exec(buffer);
      // A CR at the end of a chunk might be the first half of CRLF.
      if (end && (end[0] !== "\r" || lineEnd.lastIndex < buffer.length || eof)) {
        const boundary = end.index === lineStart;
        lineStart = offset = lineEnd.lastIndex;
        if (offset > MAX_SSE_BUFFER) throw new UpstreamError();
        if (!boundary) continue;
        const frame = buffer.slice(0, offset);
        buffer = buffer.slice(offset);
        lineStart = offset = 0;
        ready = false;
        parser.feed(frame);
        started ||= ready;
        if (started) {
          const data = prelude + frame;
          prelude = "";
          return { data };
        }
        prelude += frame;
        if (prelude.length > MAX_SSE_BUFFER) throw new UpstreamError();
        continue;
      }
      if (buffer.length > MAX_SSE_BUFFER) throw new UpstreamError();
      if (eof) {
        if (!terminal || buffer.length) throw new StreamIncompleteError(usage);
        return { done: true };
      }
      offset = end?.index ?? buffer.length;
      const { done, value } = await reader.read();
      eof = done;
      if (value) {
        lastActivity = Date.now();
        buffer += value;
      }
    }
  }, () => releaseReader(reader), options, () => lastActivity, (failure) => options.onFinish?.(usage, failure));
}

/** Preserve native SSE bytes. Without an inspector, only watch delimiters for safe idle pings. */
export function passthroughStream(body: ReadableStream<Uint8Array>, options: StreamOptions, inspect?: NativeFrameInspector) {
  if (inspect) return inspectedPassthrough(body, options, inspect);
  const reader = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: options.signal }).getReader();
  let lastActivity = Date.now();
  let tail = 0;
  return relay(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { done: true };
      if (!value.byteLength) continue;
      lastActivity = Date.now();
      for (let i = Math.max(0, value.byteLength - 4); i < value.byteLength; i++) tail = (tail << 8) | value[i]!;
      return { data: value };
    }
  }, () => releaseReader(reader), options, () => lastActivity,
    (failure) => options.onFinish?.(undefined, failure),
    () => (tail & 0xffff) === 0x0a0a || (tail & 0xffffff) === 0x0a0d0a || tail === 0x0d0a0d0a);
}
