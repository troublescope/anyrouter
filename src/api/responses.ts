import { z } from "zod";
import { STREAM_INCOMPLETE, STREAM_INCOMPLETE_MESSAGE } from "../providers/sse";
import { isRecord, UpstreamError, type UpstreamUsage } from "../providers/types";
import { firstChoice, outputId, sseEvent, toolDeltas, type ChatOutput, type StreamOutput } from "./chat-output";
import { toolResultInfo, type ChatRequest } from "./chat-schema";
import { errorResponse } from "./errors";

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const callId = z.string().min(1).max(256);
const text = z.union([z.string(), z.array(z.object({ type: z.enum(["input_text", "output_text"]), text: z.string() }))]);
const item = z.union([
  z.object({ type: z.literal("message").optional(), role: z.enum(["user", "assistant", "system", "developer"]), content: text }),
  z.object({ type: z.literal("function_call"), call_id: callId, name, arguments: z.string() }),
  z.object({ type: z.literal("function_call_output"), call_id: callId, output: text, is_error: z.boolean().optional() }),
  // Stateless clients can replay opaque reasoning items. Chat adapters cannot use them.
  z.object({ type: z.literal("reasoning") }),
]);
export const responsesSchema = z.object({
  previous_response_id: z.null({ error: "previous_response_id is not supported; send the conversation in input instead" }).optional(),
  model: z.string().min(1).max(200),
  input: z.union([z.string(), z.array(item).min(1)]),
  instructions: z.string().nullish(),
  tools: z.array(z.object({ type: z.literal("function"), name, description: z.string().nullish(),
    parameters: z.record(z.string(), z.unknown()).nullish(), strict: z.boolean().nullish(),
  })).max(128).optional(),
  tool_choice: z.union([z.enum(["none", "auto", "required"]), z.object({ type: z.literal("function"), name })]).optional(),
  parallel_tool_calls: z.boolean().optional(),
  max_output_tokens: z.int().positive().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  reasoning: z.object({ effort: z.string().max(64).nullish() }).nullish(),
  stream: z.boolean().optional(),
}).superRefine((input, ctx) => {
  const choice = input.tool_choice;
  if (typeof choice === "object" && !input.tools?.some((tool) => tool.name === choice.name)) {
    ctx.addIssue({ code: "custom", path: ["tool_choice"], message: "Selected function must be declared in tools" });
  }
});

const toText = (content: z.infer<typeof text>) => typeof content === "string" ? content : content.map((part) => part.text).join("");

export function responsesToChat(input: z.infer<typeof responsesSchema>): ChatRequest {
  const messages: ChatRequest["messages"] = [];
  if (input.instructions) messages.push({ role: "system", content: input.instructions });
  if (typeof input.input === "string") messages.push({ role: "user", content: input.input });
  else for (const item of input.input) {
    if (item.type === "function_call") {
      const call = { id: item.call_id, type: "function" as const, function: { name: item.name, arguments: item.arguments } };
      const last = messages.at(-1);
      if (last?.role === "assistant") (last.tool_calls ??= []).push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (item.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: toText(item.output), [toolResultInfo]: {
        isError: item.is_error, parts: typeof item.output === "string" ? undefined : item.output,
      } });
    } else if (item.type !== "reasoning") {
      messages.push({ role: item.role, content: toText(item.content) });
    }
  }
  return {
    model: input.model, messages, stream: input.stream, max_completion_tokens: input.max_output_tokens ?? undefined,
    temperature: input.temperature, reasoning_effort: input.reasoning?.effort ?? undefined,
    parallel_tool_calls: input.parallel_tool_calls,
    tools: input.tools?.length ? input.tools.map(({ name, description, parameters, strict }) => ({ type: "function", function: {
      name, description: description ?? undefined, parameters: parameters ?? undefined, strict,
    } })) : undefined,
    tool_choice: typeof input.tool_choice === "object" ? { type: "function", function: { name: input.tool_choice.name } } : input.tool_choice,
  };
}

type Status = "in_progress" | "completed" | "incomplete";
const outputText = (text = "") => ({ type: "output_text" as const, text, annotations: [] });
const outputMessage = (status: Status, content: ReturnType<typeof outputText>[]) => ({
  id: outputId("msg_"), type: "message" as const, role: "assistant" as const, status, content,
});
const outputFunction = (status: Status, name: string, args: string, id?: string) => ({
  id: outputId("fc_"), call_id: id ?? outputId("call_"), type: "function_call" as const, status, name, arguments: args,
});
type OutputItem = ReturnType<typeof outputMessage> | ReturnType<typeof outputFunction>;

function responseUsage(usage?: UpstreamUsage) {
  if (!usage) return null;
  const input_tokens = usage.prompt_tokens ?? 0;
  const output_tokens = usage.completion_tokens ?? 0;
  return {
    input_tokens, output_tokens, total_tokens: usage.total_tokens ?? input_tokens + output_tokens,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0 },
    output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 },
  };
}

function incompleteReason(reason: unknown) {
  return reason === "length" ? "max_output_tokens" : reason === "content_filter" ? "content_filter" : null;
}

function responseObject(input: ChatRequest, id: string, createdAt: number, status: Status, output: OutputItem[], reason: unknown, usage?: UpstreamUsage) {
  const incomplete = incompleteReason(reason);
  return {
    id, object: "response", created_at: createdAt, model: input.model, status, error: null,
    incomplete_details: incomplete ? { reason: incomplete } : null, output, usage: responseUsage(usage),
    parallel_tool_calls: input.parallel_tool_calls ?? true, store: false,
  };
}

const createdAt = (value: unknown) => typeof value === "number" ? value : Math.floor(Date.now() / 1000);

function responseStream(input: ChatRequest): StreamOutput {
  let id = "";
  let created = 0;
  let sequence = 0;
  let reason: unknown;
  let chars = 0;
  let message: { item: ReturnType<typeof outputMessage>; index: number } | undefined;
  const output: OutputItem[] = [];
  const tools = new Map<number, { id?: string; args: string; index?: number; item?: ReturnType<typeof outputFunction> }>();
  const event = (type: string, data: object) => sseEvent(type, { sequence_number: sequence++, ...data });
  const append = (value: string) => {
    chars += value.length;
    // A completed Responses event carries the final text and arguments as well as the deltas.
    if (chars > 4 * 1024 * 1024) throw new UpstreamError();
    return value;
  };
  return {
    error: () => event("error", { code: STREAM_INCOMPLETE, message: STREAM_INCOMPLETE_MESSAGE, param: null }),
    chunk(chunk) {
      let wire = "";
      if (!id) {
        id = outputId("resp_", chunk.id);
        created = createdAt(chunk.created);
        wire = event("response.created", { response: responseObject(input, id, created, "in_progress", [], null) });
      }
      const choice = firstChoice(chunk);
      if (typeof choice.finish_reason === "string") reason = choice.finish_reason;
      if (!isRecord(choice.delta)) return wire;
      if (typeof choice.delta.content === "string" && choice.delta.content) {
        if (!message) {
          message = { item: outputMessage("in_progress", []), index: output.length };
          output.push(message.item);
          wire += event("response.output_item.added", { output_index: message.index, item: message.item });
          const part = outputText();
          message.item.content.push(part);
          wire += event("response.content_part.added", { item_id: message.item.id, output_index: message.index, content_index: 0, part });
        }
        const delta = append(choice.delta.content);
        message.item.content[0]!.text += delta;
        wire += event("response.output_text.delta", { item_id: message.item.id, output_index: message.index, content_index: 0, delta, logprobs: [] });
      }
      for (const part of toolDeltas(choice.delta.tool_calls)) {
        let tool = tools.get(part.index);
        if (!tool) tools.set(part.index, tool = { args: "" });
        tool.id ??= part.id;
        tool.args += append(part.args);
        if (!tool.item) {
          if (!part.name) continue;
          tool.item = outputFunction("in_progress", part.name, "", tool.id);
          tool.index = output.length;
          output.push(tool.item);
          wire += event("response.output_item.added", { output_index: tool.index, item: tool.item });
        }
        if (tool.args) {
          tool.item.arguments += tool.args;
          wire += event("response.function_call_arguments.delta", { item_id: tool.item.id, output_index: tool.index, delta: tool.args });
          tool.args = "";
        }
      }
      return wire;
    },
    finish(usage) {
      if ([...tools.values()].some((tool) => !tool.item)) throw new UpstreamError();
      const status = incompleteReason(reason) ? "incomplete" : "completed";
      let wire = "";
      for (const [output_index, item] of output.entries()) {
        item.status = status;
        if (item.type === "message") {
          const part = item.content[0]!;
          const fields = { item_id: item.id, output_index, content_index: 0 };
          wire += event("response.output_text.done", { ...fields, text: part.text, logprobs: [] });
          wire += event("response.content_part.done", { ...fields, part });
        } else {
          wire += event("response.function_call_arguments.done", { item_id: item.id, output_index, name: item.name, arguments: item.arguments });
        }
        wire += event("response.output_item.done", { output_index, item });
      }
      return wire + event(`response.${status}`, { response: responseObject(input, id, created, status, output, reason, usage) });
    },
  };
}

export const responsesOutput: ChatOutput = {
  error: errorResponse,
  completion(body, input) {
    const data = body as { id?: unknown; created?: unknown; usage?: UpstreamUsage };
    const choice = firstChoice(body);
    const message = isRecord(choice.message) ? choice.message : {};
    const status = incompleteReason(choice.finish_reason) ? "incomplete" : "completed";
    const output: OutputItem[] = [];
    if (typeof message.content === "string" && message.content) output.push(outputMessage(status, [outputText(message.content)]));
    for (const part of toolDeltas(message.tool_calls)) {
      if (!part.name) throw new UpstreamError();
      output.push(outputFunction(status, part.name, part.args || "{}", part.id));
    }
    return responseObject(input, outputId("resp_", data.id), createdAt(data.created), status, output, choice.finish_reason, data.usage);
  },
  stream: responseStream,
};
