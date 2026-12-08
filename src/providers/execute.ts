import { readJson } from "../api/json";
import type { UpstreamUsage } from "../usage";
import { normalizeStream } from "./sse";
import { UpstreamError } from "./types";
import type { ProviderAdapter, ProviderCall } from "./types";

const START_TIMEOUT_MS = 25_000;
const STREAM_TIMEOUT_MS = 5 * 60_000;
const MAX_COMPLETION_BYTES = 8 * 1024 * 1024;

function upstreamError(error: unknown, signal: AbortSignal): UpstreamError {
  if (signal.aborted) return new UpstreamError(504);
  return error instanceof UpstreamError ? error : new UpstreamError();
}

export async function executeProvider(
  adapter: ProviderAdapter,
  call: ProviderCall,
  apiKey: string,
  clientSignal: AbortSignal,
  notifyFailure: (error: UpstreamError) => Promise<void>,
  onUsage?: (usage: UpstreamUsage) => void,
): Promise<Response> {
  const controller = new AbortController();
  const signals = [clientSignal, controller.signal];
  if (call.input.stream) signals.push(AbortSignal.timeout(STREAM_TIMEOUT_MS));
  const signal = AbortSignal.any(signals);
  const timeout = setTimeout(() => controller.abort(), START_TIMEOUT_MS);
  try {
    const upstream = adapter.request(call, apiKey);
    const headers = new Headers(upstream.headers);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", call.input.stream ? "text/event-stream" : "application/json");
    let response = await fetch(upstream.url, {
      method: "POST", headers, signal, redirect: "error", body: JSON.stringify(upstream.body),
    });
    if (!response.ok) {
      // Provider-specific self-recovery (e.g. FreePi session lease): release, then retry once.
      const errorBody = await response.clone().text().catch(() => null);
      console.error(JSON.stringify({
        message: "upstream_execute_failed",
        method: "POST",
        url: upstream.url,
        modelId: call.upstreamModel,
        status: response.status,
        body: (errorBody ?? "")
          .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]")
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
          .slice(0, 300),
      }));
      const retry = adapter.recover
        ? await adapter.recover(call, apiKey, response.status, errorBody).catch(() => false)
        : false;
      if (!retry) throw new UpstreamError(response.status, response.headers.get("Retry-After"));
      const retriedUpstream = adapter.request(call, apiKey);
      const retryHeaders = new Headers(retriedUpstream.headers);
      retryHeaders.set("Content-Type", "application/json");
      retryHeaders.set("Accept", call.input.stream ? "text/event-stream" : "application/json");
      response = await fetch(retriedUpstream.url, {
        method: "POST", headers: retryHeaders, signal, redirect: "error", body: JSON.stringify(retriedUpstream.body),
      });
    }
    if (!response.ok) throw new UpstreamError(response.status, response.headers.get("Retry-After"));
    const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (!call.input.stream) {
      if (mediaType !== "application/json") throw new UpstreamError();
      const completion = adapter.completion(await readJson(response.body, MAX_COMPLETION_BYTES), call);
      return Response.json(completion);
    }
    if (!response.body || mediaType !== "text/event-stream") throw new UpstreamError();
    const stream = await normalizeStream(response.body, adapter.stream(call), clientSignal, async (error) => {
      const failure = upstreamError(error, signal);
      await notifyFailure(failure);
      return failure;
    }, onUsage);
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" },
    });
  } catch (error) {
    console.error(JSON.stringify({ message: "upstream_execute_error", detail: error instanceof Error ? error.message : String(error) }));
    const failure = upstreamError(error, signal);
    controller.abort(); // also discards bodies of unsuccessful upstream responses
    throw failure;
  } finally {
    clearTimeout(timeout);
  }
}
