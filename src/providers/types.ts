import type { EventSourceMessage } from "eventsource-parser";
import type { ChatRequest } from "../api/chat-schema";
import type { RouterHop } from "../api/hop";
import type { NativeMessagesRequest } from "../api/messages-input";

/** Built-in provider ids shipped with this codebase. The DB column is free-form (migration 0011);
 * built-ins live in providers/index.ts; custom accounts carry per-account settings. */
export type BuiltInProviderName = "openai" | "anthropic" | "openrouter" | "agentrouter" | "opencode" | "freepi" | "fortytwo" | "megaseek" | "nvidia" | "numes" | "pirouter" | "xingchi" | "jarvis" | "antigravity";
export type ProviderName = string;

export interface ProviderCall {
  input: ChatRequest;
  upstreamModel: string;
  created: number;
  /** Provider account serving the request; adapters may key per-account state (e.g. FreePi session id) on it. */
  accountId?: string;
  routerHop?: RouterHop;
  nativeMessages?: NativeMessagesRequest;
  /** Remaining context after reserving prompt tokens; caps required adapter defaults. */
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
}

export interface UpstreamUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_input_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  buyer_cost_micro?: number;
  cost?: number;
}

export interface StreamPacket {
  chatCompletion?: boolean;
  chunks: Record<string, unknown>[];
  usage?: UpstreamUsage;
  /** The provider confirmed completion; usage may still follow. */
  terminal?: boolean;
  /** Nothing follows this packet; without a terminal signal it is an incomplete stream. */
  done?: true;
}

export type EventMapper = (event: EventSourceMessage) => StreamPacket | undefined;
export type NativeFrameInspector = (event: EventSourceMessage) => { usage?: UpstreamUsage; terminal?: boolean; chars?: number } | undefined;

export interface ProviderModelsRequest {
  url: string;
  headers: HeadersInit;
  method?: "GET" | "POST";
  body?: string;
}

export interface ProviderModelsEnv {
  ANTIGRAVITY_CLIENT_SECRET?: string;
}

export interface ProviderAdapter {
  isRouter?: boolean;
  /** The upstream rejects non-streaming requests; always send stream=true and collect SSE for JSON clients. */
  forceStream?: boolean;
  requestTimeoutMs?: number;
  errorSecrets?: readonly string[];
  request(call: ProviderCall, apiKey: string): { url: string; headers: HeadersInit; body: object };
  models?(apiKey: string, env?: ProviderModelsEnv): ProviderModelsRequest | Promise<ProviderModelsRequest>; 
  /**
   * Optional recovery for a provider-specific rejection.
   * Return true when recovery succeeds; only endpoint mismatches are replayed.
   */
  recover?(call: ProviderCall, apiKey: string, status: number, errorBody: string | null): Promise<boolean>;
  persistEndpoint?(): Promise<void>;
  completion(body: unknown, call: ProviderCall): object;
  /** Direct Messages response, without translating to Chat Completions. Also opts in to native SSE. */
  nativeMessages?(body: unknown, call: ProviderCall): { body: object; usage: UpstreamUsage };
  /** Inspect native frames for protocol errors and usage without rewriting their bytes. */
  inspectNativeStream?(): NativeFrameInspector;
  /** Observe usage while relaying trusted native chunks immediately. */
  observeNativeStream?(): NativeFrameInspector;
  stream(call: ProviderCall): EventMapper;
}

type UpstreamErrorCode = "content_blocked" | "model_not_found" | "model_unavailable" | "context_length_exceeded" | "unsupported_max_tokens" | "endpoint_mismatch";

const CONTEXT_OVERFLOW_CODES = new Set([
  "context_length_exceeded", "context_window_exceeded", "max_context_length_exceeded", "context_overflow", "prompt_too_long", "input_too_long",
]);

export class UpstreamError extends Error {
  constructor(readonly status = 502, readonly retryAfter: string | null = null, readonly code?: UpstreamErrorCode) {
    super(`Upstream failure (${status})`);
  }
}

export function alternateEndpointHint(responses: boolean, body: string | null) {
  const hint = responses ? /chat\/completions|chat completions api/i : /\/responses|responses api/i;
  return hint.test(body ?? '');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function payloadError(body: unknown): Record<string, unknown> {
  const record = isRecord(body) ? body : {};
  return isRecord(record.error) ? record.error : record;
}

function payloadErrorLabels(error: Record<string, unknown>): string[] {
  return [error.type, error.code, error.status].filter((label): label is string => typeof label === "string")
    .map((label) => label.toLowerCase().replaceAll("-", "_"));
}

export function providerErrorCode(status: number, body: unknown): UpstreamErrorCode | undefined {
  const error = payloadError(body);
  const labels = payloadErrorLabels(error);
  const message = typeof body === "string" ? body : [error.message, error.error, error.detail].find((text) => typeof text === "string") ?? "";
  if ([400, 404, 502, 503].includes(status) && !labels.includes('content_blocked') &&
      (labels.some(label => ['model_not_available', 'no_available_channel', 'model_unavailable'].includes(label)) ||
       /\b(?:no available (?:channels?|models?)|no (?:models?|channels?) available|model\b.{0,128}\bnot available)\b|无可用渠道/i.test(message))) return 'model_unavailable';
  if (status === 400) {
    if (labels.includes("content_blocked")) return "content_blocked";
    // A paused/temporarily unavailable model must fall back, not fail the request as a client error.
    if (/(?:temporarily unavailable|is paused|暂时不可用|model (?:is )?(?:paused|disabled|unavailable))/i.test(message) ||
        labels.includes("model_unavailable") || labels.includes("model_paused")) return "model_unavailable";
    if (labels.some((label) => CONTEXT_OVERFLOW_CODES.has(label))) return "context_length_exceeded";
    if ((labels.includes("unsupported_parameter") && error.param === "max_tokens") ||
        (labels.includes("missing_required_parameter") && error.param === "max_completion_tokens") ||
        /\bmax_tokens\b/i.test(message) && /\b(?:unsupported|not supported|not allowed|unrecognized|unknown)\b/i.test(message) ||
        /\b(?:use|try)\s+['"`]?max_completion_tokens\b/i.test(message) ||
        /\bmax_completion_tokens\b['"`]?(?:\s+is)?\s+required\b/i.test(message)) return "unsupported_max_tokens";
    // Require a length signal so unrelated parameter errors still stop routing.
    if (/\b(?:max(?:imum)? context (?:length|window|size|limit)|too many tokens|request (?:is )?too long)\b/i.test(message) ||
        /\b(?:context(?:_(?:length|window))?|prompt|input|messages?|max_(?:completion_)?tokens)\b/i.test(message) &&
        /\b(?:too (?:long|large|many|high)|exceed\w*|overflow\w*|at most|less than (?:or equal to )?\d)\b/i.test(message)) {
      return "context_length_exceeded";
    }
  }
  if (status === 404) {
    if (labels.includes("model_not_found") || /^model\s*:/i.test(message) ||
        /\bmodel\b.{0,256}\b(?:not found|does not exist|not available)\b/i.test(message)) return "model_not_found";
  }
}

export class PayloadError extends UpstreamError {
  constructor(status: number, readonly detail: string, code?: UpstreamErrorCode) {
    super(status, null, code);
  }
}

// HTTP 200 can still contain a provider error, particularly on SSE connections.
export function checkPayloadError(body: unknown, event?: string): void {
  const record = isRecord(body) ? body : {};
  if (event !== "error" && record.type !== "error" && !record.error) return;
  const error = payloadError(body);
  const detail = typeof record.error === 'string' ? record.error : typeof error.message === 'string' ? error.message : '';
  const labels = payloadErrorLabels(error);
  if (labels.some((label) => label === "rate_limit_error" || label === "rate_limit_exceeded" || label === "insufficient_quota")) {
    throw new PayloadError(429, detail);
  }
  if (labels.includes("overloaded_error")) throw new PayloadError(529, detail);
  if (labels.includes("content_blocked")) throw new PayloadError(400, detail, "content_blocked");
  if (labels.includes("authentication_error") || labels.includes("invalid_api_key")) throw new PayloadError(401, detail);
  if (labels.includes("permission_error")) throw new PayloadError(403, detail);
  const missingModel = providerErrorCode(404, body);
  if (missingModel === 'model_unavailable') throw new PayloadError(503, detail, missingModel);
  if (missingModel || labels.includes("not_found_error") || labels.includes("not_found")) throw new PayloadError(404, detail, missingModel);
  if (labels.includes("request_too_large")) throw new PayloadError(413, detail);
  const badRequest = providerErrorCode(400, body);
  if (badRequest === 'model_unavailable') throw new PayloadError(503, detail, badRequest);
  if (badRequest === "context_length_exceeded" || labels.includes("invalid_request_error")) throw new PayloadError(400, detail, badRequest);
  throw new PayloadError(502, detail);
}
