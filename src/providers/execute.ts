import { createParser, type EventSourceMessage } from "eventsource-parser";
import type { ChatOutput } from "../api/chat-output";
import { outputLength } from '../cost';
import type { ProxiedFetchInit } from "../net/proxy";
import { routedProviderHeaders } from "../api/hop";
import { readJson, readText } from "../api/json";
import { redact, redactUpstreamError } from "../redact";
import { normalizeStream, passthroughStream, sseResponse, StreamIncompleteError } from "./sse";
import type { StreamMetrics } from '../admin/contracts';
const encoder = new TextEncoder();
import { checkPayloadError, isRecord, PayloadError, providerErrorCode, UpstreamError } from "./types";
import type { ProviderAdapter, ProviderCall, UpstreamUsage } from "./types";

export function startTimeoutMs(ttfb?: number | null) {
  return Math.min(90_000, Math.max(25_000, Math.ceil((ttfb ?? 0) * 3)));
}
const STREAM_TIMEOUT_MS = 5 * 60_000;
const MAX_COMPLETION_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

function upstreamError(error: unknown, signal: AbortSignal): UpstreamError {
  if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) return new UpstreamError(504);
  if (!(error instanceof UpstreamError)) return new UpstreamError();
  return [408, 522, 524].includes(error.status) ? new UpstreamError(504, error.retryAfter) : error;
}

interface ExecutionOptions {
  recentTtfbMs?: number | null;
  stripUnsupportedParameters?: boolean;
  onStripped?: (fields: string[]) => void;
  onRetry?: (status: number) => void;
  /** Egress override (proxy dial + userspace TLS) when the account has a proxy configured. */
  transport?: (url: string, init: ProxiedFetchInit) => Promise<Response>;
  output?: ChatOutput;
  onTtfb?: (ms: number) => void;
  onUsage?: (usage: UpstreamUsage | undefined, chars: number) => void;
  onSanitizedRequestBody?: (body: string) => void;
  onUpstreamResponse?: (status: number, errorBody?: string) => void;
  onEndpointMismatch?: (detail: string) => void;
  onSend?: () => void;
  stream?: {
    metrics?: StreamMetrics;
    keepAliveMs: number;
    onFinish: (usage: UpstreamUsage | undefined, failure?: UpstreamError, chars?: number) => void;
  };
}

// Retain only the values needed for redaction, not the request body or transport.
function streamFailure(signal: AbortSignal, client: AbortSignal, secrets: string[],
  report: ExecutionOptions['onUpstreamResponse'], metrics?: StreamMetrics) {
  return (error: unknown) => {
    if (error instanceof PayloadError) {
      if (error.detail) report?.(200, redactUpstreamError(error.detail, secrets));
      error = new UpstreamError(error.status, null, error.code);
    }
    const failure = upstreamError(error, signal);
    if (metrics) {
      metrics.abortSide = client.aborted ? 'client' : signal.aborted ? 'worker' : 'upstream';
      metrics.subtype = client.aborted ? 'client_abort' : signal.aborted ? (metrics.firstByteMs === undefined ? 'start_timeout' : 'stream_timeout')
        : error instanceof StreamIncompleteError ? error.subtype
        : error instanceof SyntaxError ? 'invalid_json_frame'
        : failure.status === 504 ? 'upstream_timeout'
        : error instanceof UpstreamError ? error.code ?? `provider_${error.status}`
        : error instanceof Error && error.name === 'AbortError' ? 'upstream_abort'
        : 'stream_read_error';
    }
    return failure;
  };
}

/** Reassemble a forced-stream upstream response into one chat completion for JSON clients. */
async function collectStreamCompletion(
  adapter: ProviderAdapter, call: ProviderCall, body: ReadableStream<Uint8Array>,
  signal: AbortSignal, onFirstPacket: () => void,
): Promise<object> {
  const mapEvent = adapter.stream(call);
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const events: EventSourceMessage[] = [];
  const parser = createParser({
    maxBufferSize: 1024 * 1024,
    onEvent: event => events.push(event),
    onError(error) { if (error.type === "max-buffer-size-exceeded") throw error; },
  });
  let id: string | undefined;
  let created: number | undefined;
  let content = "", reasoning = "", finishReason: string | null = null;
  let usage: UpstreamUsage | undefined;
  let terminal = false, done = false, first = true, eof = false, cursor = 0;
  const toolCalls = new Map<number, { id?: string, function: { name: string, arguments: string } }>();
  try {
    for (;;) {
      signal.throwIfAborted();
      if (cursor === events.length) {
        if (eof) break;
        const next = await reader.read();
        if (next.done) { eof = true; decoder.decode(); continue; }
        if (!next.value.length) continue;
        parser.feed(decoder.decode(next.value, { stream: true }));
        continue;
      }
      const event = events[cursor++]!;
      if (event.data === "[DONE]") { done = true; break; }
      const packet = mapEvent(event);
      if (!packet) continue;
      if (first) { first = false; onFirstPacket(); }
      if (packet.usage) usage = { ...usage, ...packet.usage };
      if (packet.terminal) terminal = true;
      for (const chunk of packet.chunks) {
        id ??= typeof chunk.id === "string" ? chunk.id : undefined;
        created ??= typeof chunk.created === "number" ? chunk.created : undefined;
        const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
        if (!isRecord(choice)) continue;
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
        const delta = choice.delta;
        if (!isRecord(delta)) continue;
        if (typeof delta.content === "string") content += delta.content;
        if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
        if (Array.isArray(delta.tool_calls)) {
          for (const tool of delta.tool_calls) {
            if (!isRecord(tool) || typeof tool.index !== "number") continue;
            let entry = toolCalls.get(tool.index);
            if (!entry) toolCalls.set(tool.index, entry = { function: { name: "", arguments: "" } });
            if (typeof tool.id === "string") entry.id = tool.id;
            if (isRecord(tool.function)) {
              if (typeof tool.function.name === "string") entry.function.name = tool.function.name;
              if (typeof tool.function.arguments === "string") entry.function.arguments += tool.function.arguments;
            }
          }
        }
        if (content.length + reasoning.length > MAX_COMPLETION_BYTES) throw new UpstreamError();
      }
      if (packet.done) { done = true; break; }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!done || !terminal || !id) throw new UpstreamError();
  const calls = [...toolCalls.entries()].sort(([a], [b]) => a - b).map(([, entry]) => ({
    ...(entry.id ? { id: entry.id } : {}), type: "function", function: entry.function,
  }));
  return {
    id, object: "chat.completion", created: created ?? call.created, model: call.input.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant", content: content || (calls.length ? null : ""),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      },
      finish_reason: finishReason ?? (calls.length ? "tool_calls" : "stop"),
    }],
    ...(usage ? { usage } : {}),
  };
}

function errorCode(status: number, raw: string | null) {
  if (!raw) return;
  let body: unknown = raw;
  try { body = JSON.parse(raw); } catch { /* Keep plain-text error bodies for classification. */ }
  return providerErrorCode(status, body);
}

// Keep tool contracts, output limits, stop conditions and storage preferences intact.
const optional = ['reasoning_effort', 'reasoning', 'temperature', 'top_p', 'frequency_penalty', 'presence_penalty',
  'seed', 'stream_options', 'parallel_tool_calls', 'verbosity', 'metadata', 'user', 'n'];

export function stripOptional(body: object) {
  const copy: Record<string, unknown> = { ...body };
  const stripped = optional.filter(name => copy[name] !== undefined);
  for (const name of stripped) delete copy[name];
  return { body: copy, stripped };
}

class HttpRejection extends UpstreamError {}

export async function executeProvider(
  adapter: ProviderAdapter,
  call: ProviderCall,
  apiKey: string,
  clientSignal: AbortSignal,
  options?: ExecutionOptions,
): Promise<Response> {
  let strip = !call.nativeMessages && !!options?.stripUnsupportedParameters;
  for (let attempt = 0; ; attempt++) {
    const upstream = adapter.request(call, apiKey);
    if (strip) {
      const result = stripOptional(upstream.body);
      upstream.body = result.body;
      if (result.stripped.length) options?.onStripped?.(result.stripped);
    }
    try {
      const response = await executeOnce(adapter, call, upstream, apiKey, clientSignal, attempt === 0, options);
      await adapter.persistEndpoint?.().catch(() => console.warn('endpoint_preference_update_failed'));
      return response;
    } catch (error) {
      if (attempt || !(error instanceof UpstreamError) || error instanceof StreamIncompleteError ||
          clientSignal.aborted || error.retryAfter || options?.stream?.metrics?.bytesStreamed) throw error;
      const transient = error.code === 'model_unavailable' || error.status === 529 ||
        error instanceof HttpRejection && error.status >= 500 && error.status !== 508;
      const simplify = !strip && !call.nativeMessages && (error.code === 'model_unavailable' || error.status === 400 && !error.code)
        && stripOptional(upstream.body).stripped.length > 0;
      if (!simplify && !transient && error.code !== 'endpoint_mismatch') throw error;
      strip ||= simplify;
      if (transient) await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 150));
      clientSignal.throwIfAborted();
      options?.onRetry?.(error.status);
    }
  }
}

async function executeOnce(adapter: ProviderAdapter, call: ProviderCall, upstream: ReturnType<ProviderAdapter['request']>,
  apiKey: string, clientSignal: AbortSignal, canRecover: boolean, options?: ExecutionOptions): Promise<Response> {
  const controller = new AbortController();
  const signals = [clientSignal, controller.signal];
  if (call.input.stream || adapter.forceStream) signals.push(AbortSignal.timeout(STREAM_TIMEOUT_MS));
  const signal = AbortSignal.any(signals);
  const metrics = options?.stream?.metrics;
  const secrets = [apiKey, ...(adapter.errorSecrets ?? [])];
  const classify = streamFailure(signal, clientSignal, secrets, options?.onUpstreamResponse, metrics);
  const timeout = setTimeout(() => controller.abort(), adapter.requestTimeoutMs ?? startTimeoutMs(options?.recentTtfbMs));
  try {
    const upstreamStartedAt = Date.now();
    const headers = routedProviderHeaders(upstream, adapter.isRouter, call.routerHop);
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (!headers.has("Accept")) headers.set("Accept", call.input.stream ? "text/event-stream" : "application/json");
    const body = JSON.stringify(upstream.body);
    if (metrics) metrics.requestBytes = encoder.encode(body).byteLength;
    options?.onSanitizedRequestBody?.(redact(body, secrets));
    const init: ProxiedFetchInit = { method: "POST", headers, signal, body };
    options?.onSend?.();
    const response = await (options?.transport ? options.transport(upstream.url, init) : fetch(upstream.url, { ...init, redirect: "error" }));
    if (!response.ok) {
      const errorBody = await readText(response.body, MAX_ERROR_BYTES).catch(() => null);
      const code = errorCode(response.status, errorBody);
      const sanitized = redactUpstreamError(errorBody ?? "", secrets);
      options?.onUpstreamResponse?.(response.status, sanitized);
      console.error(JSON.stringify({
        message: "upstream_execute_failed",
        method: "POST",
        url: redact(upstream.url, secrets),
        modelId: redact(call.upstreamModel, secrets),
        status: response.status,
        body: sanitized,
      }));
      // FreePi can release an obsolete session lease, but the 429 still counts and falls back.
      const endpointMismatch = !code && (response.status === 400 || response.status === 404) && !response.headers.has('Retry-After');
      const recoverable = response.status === 400 || response.status === 404
        ? endpointMismatch
        : (response.status === 409 || response.status === 429 && !response.headers.has("Retry-After")) && errorBody?.includes("concurrent_session");
      const recovered = canRecover && recoverable && adapter.recover
        ? await adapter.recover(call, apiKey, response.status, errorBody).catch(() => false)
        : false;
      if (endpointMismatch && recovered) options?.onEndpointMismatch?.(sanitized);
      throw new HttpRejection(response.status, response.headers.get('Retry-After'), endpointMismatch && recovered ? 'endpoint_mismatch' : code);
    }
    options?.onUpstreamResponse?.(response.status);
    const headerTtfb = Date.now() - upstreamStartedAt;
    const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    const nativeMessages = call.nativeMessages && adapter.nativeMessages;
    if (!call.input.stream) {
      if (adapter.forceStream && !nativeMessages && mediaType === "text/event-stream" && response.body) {
        options?.onTtfb?.(headerTtfb);
        const completion = await collectStreamCompletion(adapter, call, response.body, signal, () => clearTimeout(timeout));
        const collectedUsage = (completion as { usage?: unknown }).usage;
        options?.onUsage?.(isRecord(collectedUsage) ? collectedUsage as UpstreamUsage : undefined, outputLength(completion));
        return Response.json(options?.output?.completion(completion, call.input) ?? completion);
      }
      if (mediaType !== "application/json") throw new UpstreamError();
      const body = await readJson(response.body, MAX_COMPLETION_BYTES);
      options?.onTtfb?.(headerTtfb);
      if (nativeMessages) {
        const completion = nativeMessages(body, call);
        options?.onUsage?.(completion.usage, outputLength(completion.body));
        return Response.json(completion.body);
      }
      const completion = adapter.completion(body, call);
      const usage = (completion as { usage?: unknown }).usage;
      options?.onUsage?.(isRecord(usage) ? usage as UpstreamUsage : undefined, outputLength(completion));
      return Response.json(options?.output?.completion(completion, call.input) ?? completion);
    }
    if (!response.body || mediaType !== "text/event-stream") {
      if (mediaType === 'application/json') {
        checkPayloadError(await readJson(response.body, MAX_ERROR_BYTES).catch(() => null));
      }
      throw new StreamIncompleteError(undefined, response.body ? 'unexpected_content_type' : 'empty_body');
    }
    // Only scalar request metadata is needed after the upload.
    const { model, parallel_tool_calls } = call.input;
    const input = { model, parallel_tool_calls, messages: [] };
    const streamOptions = {
      signal, clientSignal,
      includeUsage: call.input.stream_options?.include_usage === true,
      keepAliveMs: options?.stream?.keepAliveMs,
      output: options?.output?.stream(input),
      metrics, onFailure: classify,
      onFinish: options?.stream?.onFinish,
    };
    const stream = nativeMessages ? await passthroughStream(response.body, streamOptions, adapter.inspectNativeStream?.(), adapter.observeNativeStream?.())
      : await normalizeStream(response.body, adapter.stream({ input, created: call.created, upstreamModel: call.upstreamModel }), streamOptions);
    options?.onTtfb?.(Date.now() - upstreamStartedAt);
    return sseResponse(stream);
  } catch (error) {
    console.error(JSON.stringify({ message: "upstream_execute_error", detail: redact(error instanceof Error ? error.message : String(error), secrets) }));
    const failure = classify(error);
    controller.abort(); // also discards bodies of unsuccessful upstream responses
    throw failure;
  } finally {
    clearTimeout(timeout);
  }
}
