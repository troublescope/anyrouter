import type { UpstreamError, UpstreamUsage } from "../providers/types";
import { isRecord } from "../providers/types";
import type { ChatRequest } from "./chat-schema";
import type { errorResponse } from "./errors";

export interface StreamOutput {
  chunk(data: Record<string, unknown>, usage?: UpstreamUsage): string;
  finish(usage?: UpstreamUsage): string;
  error(failure: UpstreamError): string;
  keepAlive?: string;
}

export interface ChatOutput {
  error: typeof errorResponse;
  completion(body: object, input: ChatRequest): object;
  stream(input: ChatRequest): StreamOutput;
}

export function sseEvent(type: string, fields: object = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

export function firstChoice(body: object): Record<string, unknown> {
  const choices = (body as { choices?: unknown }).choices;
  return Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : {};
}

/** Adapters normalize both complete calls and streamed fragments to this shape. */
export function* toolDeltas(value: unknown) {
  if (!Array.isArray(value)) return;
  for (const [position, tool] of value.entries()) {
    if (!isRecord(tool) || !isRecord(tool.function)) continue;
    yield {
      index: typeof tool.index === "number" ? tool.index : position,
      id: typeof tool.id === "string" ? tool.id : undefined,
      name: typeof tool.function.name === "string" ? tool.function.name : undefined,
      args: typeof tool.function.arguments === "string" ? tool.function.arguments : "",
    };
  }
}

export function outputId(prefix: string, existing?: unknown) {
  return typeof existing === "string" && existing.startsWith(prefix) ? existing : `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;
}
