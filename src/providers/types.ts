import type { EventSourceMessage } from "eventsource-parser";
import type { ChatRequest } from "../api/chat-schema";

/** Built-in provider ids shipped with this codebase. The DB column is free-form (migration 0011);
 * a new provider is an adapter registered in providers/index.ts — no migration needed. */
export type BuiltInProviderName = "openai" | "anthropic" | "openrouter" | "agentrouter" | "opencode" | "freepi" | "fortytwo" | "megaseek" | "nvidia" | "numes" | "antigravity";
export type ProviderName = string;

export interface ProviderCall {
  input: ChatRequest;
  upstreamModel: string;
  created: number;
  /** Provider account serving the request; adapters may key per-account state (e.g. FreePi session id) on it. */
  accountId?: string;
}

export interface StreamPacket {
  chunks: object[];
  done?: true;
}

export type EventMapper = (event: EventSourceMessage) => StreamPacket | undefined;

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
  request(call: ProviderCall, apiKey: string): { url: string; headers: HeadersInit; body: object };
  models?(apiKey: string, env?: ProviderModelsEnv): ProviderModelsRequest | Promise<ProviderModelsRequest>; 
  /**
   * Optional recovery for a rejected upstream response (non-blocking clone of its body).
   * Return true to retry the request once (e.g. FreePi concurrent-session lease reset).
   */
  recover?(call: ProviderCall, apiKey: string, status: number, errorBody: string | null): Promise<boolean>;
  completion(body: unknown, call: ProviderCall): object;
  stream(call: ProviderCall): EventMapper;
}

export class UpstreamError extends Error {
  constructor(readonly status = 502, readonly retryAfter: string | null = null) {
    super(`Upstream failure (${status})`);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// HTTP 200 can still contain a provider error, particularly on SSE connections.
export function checkPayloadError(body: unknown, event?: string): void {
  const record = isRecord(body) ? body : {};
  if (event !== "error" && record.type !== "error" && !record.error) return;
  const error = isRecord(record.error) ? record.error : record;
  const labels = [error.type, error.code];
  if (labels.some((label) => label === "rate_limit_error" || label === "rate_limit_exceeded" || label === "insufficient_quota")) {
    throw new UpstreamError(429);
  }
  if (labels.includes("overloaded_error")) throw new UpstreamError(529);
  throw new UpstreamError();
}
