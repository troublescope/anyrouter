// Internal chat completion/stream -> Gemini generateContent shapes.
// Ported from Floway's Gemini protocol surface, reduced to AnyRouter's
// ChatOutput seam: text and thought parts stream per chunk; function calls
// are accumulated (OpenAI streams fragment arguments) and emitted whole in
// the final chunk, matching Gemini's own functionCall part shape.

import { isRecord, UpstreamError, type UpstreamUsage } from "../providers/types";
import { geminiErrorResponse } from "./errors";
import { firstChoice, toolDeltas, type ChatOutput, type StreamOutput } from "./chat-output";
import type { ChatRequest } from "./chat-schema";

function finishReason(reason: unknown): string {
  if (reason === "length") return "MAX_TOKENS";
  if (reason === "content_filter") return "SAFETY";
  return "STOP";
}

function usageMetadata(usage?: UpstreamUsage) {
  const prompt = usage?.prompt_tokens ?? 0;
  const completion = usage?.completion_tokens ?? 0;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: completion,
    totalTokenCount: prompt + completion,
    ...(cached !== undefined ? { cachedContentTokenCount: cached } : {}),
    ...(reasoning !== undefined ? { thoughtsTokenCount: reasoning } : {}),
  };
}

function publicThinking(value: Record<string, unknown>): string {
  return typeof value.reasoning_content === "string" ? value.reasoning_content
    : typeof value.reasoning === "string" ? value.reasoning : "";
}

interface AccumulatedTool { name?: string; args: string }

function toolParts(tools: Map<number, AccumulatedTool>) {
  const parts: object[] = [];
  for (const tool of tools.values()) {
    if (!tool.name) throw new UpstreamError();
    let args: unknown;
    try {
      args = JSON.parse(tool.args || "{}");
    } catch {
      throw new UpstreamError();
    }
    if (!isRecord(args)) throw new UpstreamError();
    parts.push({ functionCall: { name: tool.name, args } });
  }
  return parts;
}

function event(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function geminiStream(input: ChatRequest): StreamOutput {
  let reason: unknown;
  let responseId: string | undefined;
  const tools = new Map<number, AccumulatedTool>();
  const candidate = (parts: object[], final: boolean, usage?: UpstreamUsage) => ({
    candidates: [{
      content: { parts, role: "model" },
      ...(final ? { finishReason: finishReason(reason) } : {}),
      index: 0,
    }],
    ...(final ? { usageMetadata: usageMetadata(usage) } : {}),
    modelVersion: input.model,
    ...(responseId ? { responseId } : {}),
  });
  return {
    keepAlive: ": keep-alive\n\n",
    error: (failure) => event({ error: { code: failure.status, message: "Upstream stream ended early", status: failure.status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT" } }),
    chunk(chunk, usage) {
      if (typeof chunk.id === "string") responseId = chunk.id;
      const choice = firstChoice(chunk);
      if (typeof choice.finish_reason === "string") reason = choice.finish_reason;
      if (!isRecord(choice.delta)) return "";
      const parts: object[] = [];
      const thinking = publicThinking(choice.delta);
      if (thinking) parts.push({ thought: true, text: thinking });
      if (typeof choice.delta.content === "string" && choice.delta.content) parts.push({ text: choice.delta.content });
      for (const part of toolDeltas(choice.delta.tool_calls)) {
        let tool = tools.get(part.index);
        if (!tool) tools.set(part.index, tool = { args: "" });
        if (part.name) tool.name = part.name;
        tool.args += part.args;
        if (tool.args.length > 1024 * 1024) throw new UpstreamError();
      }
      return parts.length ? event(candidate(parts, false)) : "";
    },
    finish(usage) {
      return event(candidate(toolParts(tools), true, usage));
    },
  };
}

export const geminiOutput: ChatOutput = {
  error: geminiErrorResponse,
  completion(body, input) {
    const data = body as { id?: unknown; usage?: UpstreamUsage };
    const choice = firstChoice(body);
    const message = isRecord(choice.message) ? choice.message : {};
    const parts: object[] = [];
    const thinking = publicThinking(message);
    if (thinking) parts.push({ thought: true, text: thinking });
    if (typeof message.content === "string" && message.content) parts.push({ text: message.content });
    const tools = new Map<number, AccumulatedTool>();
    for (const part of toolDeltas(message.tool_calls)) {
      let tool = tools.get(part.index);
      if (!tool) tools.set(part.index, tool = { args: "" });
      if (part.name) tool.name = part.name;
      tool.args += part.args;
    }
    parts.push(...toolParts(tools));
    return {
      candidates: [{
        content: { parts, role: "model" },
        finishReason: finishReason(choice.finish_reason),
        index: 0,
      }],
      usageMetadata: usageMetadata(data.usage),
      modelVersion: input.model,
      ...(typeof data.id === "string" ? { responseId: data.id } : {}),
    };
  },
  stream: (input) => geminiStream(input),
};
