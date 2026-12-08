import { STREAM_INCOMPLETE_MESSAGE } from "../providers/sse";
import { isRecord, UpstreamError, type UpstreamUsage } from "../providers/types";
import { firstChoice, outputId, sseEvent, toolDeltas, type ChatOutput, type StreamOutput } from "./chat-output";
import { anthropicErrorBody, anthropicErrorResponse } from "./errors";

function messageUsage(usage?: UpstreamUsage) {
  const read = usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens;
  const created = usage?.prompt_tokens_details?.cache_creation_input_tokens ?? usage?.cache_creation_input_tokens;
  const input_tokens = Math.max(0, (usage?.prompt_tokens ?? 0) - (read ?? 0) - (created ?? 0));
  return {
    input_tokens, output_tokens: usage?.completion_tokens ?? 0,
    ...(read !== undefined ? { cache_read_input_tokens: read } : {}),
    ...(created !== undefined ? { cache_creation_input_tokens: created } : {}),
  };
}

function stopReason(reason: unknown, hasTools: boolean) {
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter") return "refusal";
  return hasTools || reason === "tool_calls" || reason === "function_call" ? "tool_use" : "end_turn";
}

function publicThinking(message: Record<string, unknown>) {
  return typeof message.reasoning_content === "string" ? message.reasoning_content : typeof message.reasoning === "string" ? message.reasoning : "";
}

function messageStream(model: string): StreamOutput {
  let id: string | undefined;
  let reason: unknown;
  let nextBlock = 0;
  let open: { type: "text" | "thinking"; index: number } | undefined;
  const tools = new Map<number, { index?: number; id?: string; args: string }>();
  const stopBlock = (index: number) => sseEvent("content_block_stop", { index });
  function stopText() {
    if (!open) return "";
    const event = stopBlock(open.index);
    open = undefined;
    return event;
  }
  function textDelta(type: "thinking" | "text", value: string) {
    let output = "";
    if (open?.type !== type) {
      output = stopText();
      open = { type, index: nextBlock++ };
      output += sseEvent("content_block_start", { index: open.index, content_block: type === "text"
        ? { type, text: "" } : { type, thinking: "", signature: "" } });
    }
    return output + sseEvent("content_block_delta", { index: open.index, delta: type === "text"
      ? { type: "text_delta", text: value } : { type: "thinking_delta", thinking: value } });
  }
  return {
    keepAlive: sseEvent("ping"),
    error: (failure) => sseEvent("error", { error: anthropicErrorBody(failure.status, STREAM_INCOMPLETE_MESSAGE).error }),
    chunk(chunk, usage) {
      let output = "";
      if (!id) {
        id = outputId("msg_", chunk.id);
        output = sseEvent("message_start", { message: {
          id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: messageUsage(usage),
        } });
      }
      const choice = firstChoice(chunk);
      if (typeof choice.finish_reason === "string") reason = choice.finish_reason;
      if (!isRecord(choice.delta)) return output;
      const thinking = publicThinking(choice.delta);
      if (thinking) output += textDelta("thinking", thinking);
      if (typeof choice.delta.content === "string" && choice.delta.content) output += textDelta("text", choice.delta.content);
      for (const part of toolDeltas(choice.delta.tool_calls)) {
        let tool = tools.get(part.index);
        if (!tool) tools.set(part.index, tool = { args: "" });
        tool.id ??= part.id;
        if (tool.index === undefined) {
          tool.args += part.args;
          if (tool.args.length > 1024 * 1024) throw new UpstreamError();
          if (!part.name) continue;
          output += stopText();
          tool.index = nextBlock++;
          output += sseEvent("content_block_start", { index: tool.index, content_block: {
            type: "tool_use", id: tool.id ?? outputId("toolu_"), name: part.name, input: {},
          } });
        } else {
          tool.args = part.args;
        }
        if (tool.args) output += sseEvent("content_block_delta", { index: tool.index,
          delta: { type: "input_json_delta", partial_json: tool.args },
        });
        tool.args = "";
      }
      return output;
    },
    finish(usage) {
      let output = stopText();
      for (const tool of tools.values()) {
        if (tool.index === undefined) throw new UpstreamError();
        output += stopBlock(tool.index);
      }
      return output + sseEvent("message_delta", { delta: { stop_reason: stopReason(reason, tools.size > 0), stop_sequence: null },
        usage: messageUsage(usage),
      }) + sseEvent("message_stop");
    },
  };
}

export const messagesOutput: ChatOutput = {
  error: anthropicErrorResponse,
  completion(body, input) {
    const data = body as { id?: unknown; usage?: UpstreamUsage };
    const choice = firstChoice(body);
    const message = isRecord(choice.message) ? choice.message : {};
    const content: object[] = [];
    const thinking = publicThinking(message);
    if (thinking) content.push({ type: "thinking", thinking, signature: "" });
    if (typeof message.content === "string" && message.content) content.push({ type: "text", text: message.content });
    let hasTools = false;
    for (const part of toolDeltas(message.tool_calls)) {
      if (!part.name) throw new UpstreamError();
      const args: unknown = JSON.parse(part.args || "{}");
      if (!isRecord(args)) throw new UpstreamError();
      hasTools = true;
      content.push({ type: "tool_use", id: part.id ?? outputId("toolu_"), name: part.name, input: args });
    }
    return {
      id: outputId("msg_", data.id), type: "message", role: "assistant", model: input.model, content,
      stop_reason: stopReason(choice.finish_reason, hasTools), stop_sequence: null, usage: messageUsage(data.usage),
    };
  },
  stream: (input) => messageStream(input.model),
};
