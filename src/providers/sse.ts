import type { StreamOutput } from "../api/chat-output";
import { outputLength } from '../cost';
import type { StreamMetrics } from '../admin/contracts';
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { isRecord, UpstreamError } from "./types";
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
  constructor(readonly usage: UpstreamUsage | undefined, readonly subtype = 'premature_eof') { super(); }
}

export function sseResponse(body: ReadableStream<Uint8Array> | string): Response {
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" },
  });
}

interface StreamOptions {
  metrics?: StreamMetrics;
  signal: AbortSignal;
  clientSignal: AbortSignal;
  includeUsage: boolean;
  keepAliveMs?: number;
  output?: StreamOutput;
  onFailure: (error: unknown) => UpstreamError;
  onFinish?: (usage: UpstreamUsage | undefined, failure?: UpstreamError, chars?: number) => void;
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
  let waitingSince: number | undefined;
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
          waitingSince = Date.now();
          // One rolling deadline across pulls. Disarm on backpressure and
          // never commit a response with a heartbeat before real output.
          if (keepAlive === undefined) {
            keepAlive = setTimeout(function tick() {
              keepAlive = undefined;
              if (stopped || waitingSince === undefined) return;
              const remaining = keepAliveMs - (Date.now() - Math.max(waitingSince, lastActivity()));
              if (remaining <= 0 && canPing() && (controller.desiredSize ?? -1) >= 0) controller.enqueue(heartbeat);
              keepAlive = setTimeout(tick, remaining > 0 ? remaining : keepAliveMs);
            }, keepAliveMs);
          }
        }
        const packet = first ?? await read();
        first = undefined;
        waitingSince = undefined;
        if (stopped) return;
        if (packet.data) {
          const bytes = typeof packet.data === 'string' ? encoder.encode(packet.data) : packet.data;
          controller.enqueue(bytes);
          if (options.metrics) options.metrics.bytesStreamed += bytes.byteLength;
        }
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
  const reader = body.getReader();
  const events: EventSourceMessage[] = [];
  let cursor = 0;
  let remaining: Uint8Array | undefined;
  const parser = createParser({
    maxBufferSize: MAX_SSE_BUFFER,
    onEvent: event => events.push(event),
    onError(error) { if (error.type === "max-buffer-size-exceeded") throw error; },
  });
  const abortRead = () => { void reader.cancel().catch(() => undefined); };
  options.signal.addEventListener("abort", abortRead, { once: true });
  const { includeUsage, output } = options;
  let lastUsage: UpstreamUsage | undefined;
  let chars = 0;
  let terminal = false;
  let started = false;
  let envelope: Record<string, unknown> | undefined;
  let textOnly = true, hasText = false, chat = false;

  function complete(data = "", subtype = 'premature_eof'): WirePacket {
    // [DONE] confirms plain chat text, never partial tool arguments or a bare EOF.
    if (!terminal && started && subtype === 'done_without_finish' && textOnly && hasText && envelope) {
      const stop = { ...envelope, choices: [{index:0, delta:{}, finish_reason:'stop'}] };
      data += output ? output.chunk(stop,lastUsage) : `data: ${JSON.stringify(stop)}\n\n`;
      terminal = true;
      if (options.metrics) options.metrics.subtype = 'missing_finish_reason';
    }
    if (!terminal || !started) throw new StreamIncompleteError(lastUsage, !started ? 'no_output' : subtype);
    if (output) return { data: data + output.finish(lastUsage), done: true };
    if (includeUsage && envelope && lastUsage) data += `data: ${JSON.stringify({ ...envelope, choices: [], usage: lastUsage })}\n\n`;
    return { data: `${data}data: [DONE]\n\n`, done: true };
  }

  async function read(): Promise<WirePacket> {
    for (;;) {
      options.signal.throwIfAborted();
      if (cursor === events.length) {
        events.length = cursor = 0;
        if (!remaining?.length) {
          const next = await reader.read();
          options.signal.throwIfAborted();
          if (next.done) {
            decoder.decode(); // Reject incomplete UTF-8 at EOF.
            if (chat && terminal && options.metrics) options.metrics.subtype = 'missing_done';
            return complete();
          }
          if (!next.value.length) continue;
          remaining = next.value;
          lastActivity = Date.now();
        }
        // Bound event fan-out even when the transport coalesces many frames.
        const bytes = remaining.length > 16384 ? remaining.subarray(0, 16384) : remaining;
        remaining = bytes === remaining ? undefined : remaining.subarray(bytes.length);
        parser.feed(decoder.decode(bytes, { stream: true }));
        continue;
      }
      const value = events[cursor++]!;
      if (value.data === "[DONE]") return complete('', 'done_without_finish');
      const packet = mapEvent(value);
      if (!packet) continue;
      chat ||= !!packet.chatCompletion;
      if (packet.usage) lastUsage = { ...lastUsage, ...packet.usage };
      if (packet.terminal) terminal = true;
      if (packet.done && !terminal) throw new StreamIncompleteError(lastUsage, 'missing_terminal');
      let data = "";
      for (const chunk of packet.chunks) {
        chars += outputLength(chunk);
        if (packet.chatCompletion) {
          const {id,object,created,model,choices} = chunk;
          envelope = {id,object,created,model};
          const choice = Array.isArray(choices) && choices.length === 1 ? choices[0] : null;
          const delta = isRecord(choice) && choice.index === 0 ? choice.delta : null;
          if (!isRecord(delta) || delta.tool_calls || delta.function_call || delta.audio) textOnly = false;
          else if (typeof delta.content === 'string' && delta.content.trim()) hasText = true;
        }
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
  return relay(read, () => {
    options.signal.removeEventListener("abort", abortRead);
    return releaseReader(reader);
  }, options, () => lastActivity,
    (failure) => options.onFinish?.(lastUsage, failure, chars));
}

/** Inspect complete frames from custom endpoints before committing or forwarding them. */
function inspectedPassthrough(body: ReadableStream<Uint8Array>, options: StreamOptions, inspect: NativeFrameInspector) {
  const reader = body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true, ignoreBOM: true }), { signal: options.signal }).getReader();
  const lineEnd = /\r\n|[\r\n]/g;
  let buffer = "", prelude = "";
  let lineStart = 0, offset = 0;
  let ready = false, started = false, terminal = false, eof = false;
  let usage: UpstreamUsage | undefined;
  let chars = 0;
  let lastActivity = Date.now();
  const parser = createParser({ maxBufferSize: MAX_SSE_BUFFER, onEvent(event) {
    const packet = inspect(event);
    if (!packet) return;
    chars += packet.chars ?? 0;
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
  }, () => releaseReader(reader), options, () => lastActivity, (failure) => options.onFinish?.(usage, failure, chars));
}

/** Native usage observation must never delay, rewrite or reject a chunk. */
export function passthroughStream(body: ReadableStream<Uint8Array>, options: StreamOptions, inspect?: NativeFrameInspector, observe?: NativeFrameInspector) {
  if (inspect) return inspectedPassthrough(body, options, inspect);
  let usage: UpstreamUsage | undefined;
  let chars = 0;
  const decoder = new TextDecoder();
  const parser = observe && createParser({ maxBufferSize: MAX_SSE_BUFFER, onEvent(event) {
    try {
      const packet = observe(event);
      if (packet?.usage) usage = packet.usage;
      chars += packet?.chars ?? 0;
    } catch { /* Forward unrecognized frames unchanged. */ }
  } });
  const reader = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: options.signal }).getReader();
  let lastActivity = Date.now();
  let tail = 0;
  return relay(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { done: true };
      if (!value.byteLength) continue;
      lastActivity = Date.now();
      try { parser?.feed(decoder.decode(value, { stream: true })); }
      catch { parser?.reset(); } // An oversized event only affects metering.
      for (let i = Math.max(0, value.byteLength - 4); i < value.byteLength; i++) tail = (tail << 8) | value[i]!;
      return { data: value };
    }
  }, () => releaseReader(reader), options, () => lastActivity,
    (failure) => options.onFinish?.(usage, failure, chars),
    () => (tail & 0xffff) === 0x0a0a || (tail & 0xffffff) === 0x0a0d0a || tail === 0x0d0a0d0a);
}
