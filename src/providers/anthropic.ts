import { z } from "zod";
import { outputLength } from '../cost';
import type { ChatRequest } from "../api/chat-schema";
import { checkPayloadError, isRecord, UpstreamError } from "./types";
import type { EventMapper, NativeFrameInspector, ProviderAdapter, ProviderCall } from "./types";

type CacheControl = Record<string, unknown>;
type TextBlock = { type: "text"; text: string; cache_control?: CacheControl };
type ToolUse = { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: CacheControl };
type ToolResult = { type: "tool_result"; tool_use_id: string; content: TextBlock[]; cache_control?: CacheControl };
type ImageBlock = { type: "image"; source: { type: "url"; url: string } |
  { type: "base64"; media_type: string; data: string }; cache_control?: CacheControl };
type AnthropicMessage = { role: "user" | "assistant"; content: (TextBlock | ImageBlock | ToolUse | ToolResult)[] };

function textBlocks(content: string | TextBlock[] | null | undefined, messageCacheControl?: CacheControl): TextBlock[] {
  const blocks: TextBlock[] = typeof content === "string"
    ? [{ type: "text", text: content, ...(messageCacheControl ? { cache_control: messageCacheControl } : {}) }]
    : (content ?? []).map((b) => ({ type: "text" as const, text: b.text, ...(b.cache_control ? { cache_control: b.cache_control } : {}) }));
  const filtered = blocks.filter((block) => block.text !== "");
  if (messageCacheControl && filtered.length && !filtered[filtered.length - 1]!.cache_control) {
    filtered[filtered.length - 1] = { ...filtered[filtered.length - 1]!, cache_control: messageCacheControl };
  }
  return filtered;
}

function userBlocks(content: Extract<ChatRequest["messages"][number], { role: "user" }>["content"], cache?: CacheControl) {
  if (typeof content === "string") return textBlocks(content, cache);
  const blocks = content.flatMap<TextBlock | ImageBlock>((part) => {
    if (part.type === "text") return part.text ? [part] : [];
    const { url } = part.image_url;
    const base64 = /^data:(image\/(?:jpeg|png|gif|webp));base64,/.exec(url);
    if (!base64 && !/^https?:\/\//i.test(url)) throw new UpstreamError(400);
    const source: ImageBlock["source"] = base64
      ? { type: "base64", media_type: base64[1]!, data: url.slice(base64[0].length) }
      : { type: "url", url };
    return [{ type: "image", source, ...(part.cache_control ? { cache_control: part.cache_control } : {}) }];
  });
  const last = blocks.at(-1);
  if (cache && last && !last.cache_control) blocks[blocks.length - 1] = { ...last, cache_control: cache };
  return blocks;
}

function convertMessages(input: ChatRequest) {
  const system: TextBlock[] = [];
  const messages: AnthropicMessage[] = [];
  for (const message of input.messages) {
    const msgCache = message.cache_control as CacheControl | undefined;
    if (message.role === "system" || message.role === "developer") {
      // The Messages API's top-level system prompt cannot preserve the position of late instructions.
      if (messages.length) throw new UpstreamError(400);
      system.push(...textBlocks(message.content, msgCache));
      continue;
    }

    const role = message.role === "assistant" ? "assistant" : "user";
    let current = messages.at(-1);
    if (current?.role !== role) {
      current = { role, content: [] };
      messages.push(current);
    }
    if (message.role === "tool") {
      current.content.push({
        type: "tool_result",
        tool_use_id: message.tool_call_id,
        content: textBlocks(message.content),
        ...(msgCache ? { cache_control: msgCache } : {}),
      });
    } else {
      const hasToolCalls = message.role === "assistant" && Boolean(message.tool_calls?.length);
      current.content.push(...(message.role === "user" ? userBlocks(message.content, msgCache)
        : textBlocks(message.content, hasToolCalls ? undefined : msgCache)));
      if (message.role === "assistant") {
        current.content.push(...textBlocks(message.refusal));
        const calls = message.tool_calls ?? [];
        for (const [idx, call] of calls.entries()) {
          let args: unknown;
          try {
            args = JSON.parse(call.function.arguments);
          } catch {
            throw new UpstreamError(400);
          }
          if (!isRecord(args)) throw new UpstreamError(400);
          const isLast = idx === calls.length - 1;
          current.content.push({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input: args,
            ...(isLast && msgCache ? { cache_control: msgCache } : {}),
          });
        }
      }
    }
  }
  if (!messages.length || messages.some((message) => !message.content.length)) throw new UpstreamError(400);
  return { system: system.length ? system : undefined, messages };
}

function convertTools({ tools, tool_choice: choice, parallel_tool_calls: parallel }: ChatRequest) {
  if (!tools) return {};
  const disable_parallel_tool_use = parallel === undefined ? undefined : !parallel;
  const tool_choice = choice === "none" ? { type: "none" } : typeof choice === "object"
    ? { type: "tool", name: choice.function.name, disable_parallel_tool_use }
    : { type: choice === "required" ? "any" : "auto", disable_parallel_tool_use };
  return {
    tools: tools.map(({ function: fn, cache_control }) => {
      const input_schema = fn.parameters ?? { type: "object", properties: {} };
      if (input_schema.type !== "object") throw new UpstreamError(400);
      const cc = cache_control ?? fn.cache_control;
      return {
        name: fn.name,
        description: fn.description,
        input_schema,
        strict: fn.strict ?? undefined,
        ...(cc ? { cache_control: cc } : {}),
      };
    }),
    tool_choice,
  };
}

const tokenCount = z.int().nonnegative();
const usageSchema = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_creation_input_tokens: tokenCount.nullish(),
  cache_read_input_tokens: tokenCount.nullish(),
});
const partialUsage = usageSchema.partial();
const messageStart = z.object({ id: z.string().min(1), usage: partialUsage.nullish().transform(value => value ?? {}) });
const blockSchema = z.looseObject({ type: z.string() });
const toolUseSchema = z.object({ id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) });
const textSchema = z.object({ text: z.string() });
const thinkingSchema = z.object({ thinking: z.string() });
const messageResponse = messageStart.extend({
  type: z.literal("message"),
  content: z.array(blockSchema),
  stop_reason: z.string(),
});
const blockStart = z.object({ index: z.int().nonnegative(), content_block: blockSchema });
const blockDelta = z.object({ index: z.int().nonnegative(), delta: blockSchema });
const blockStop = z.object({ index: z.int().nonnegative() });
const messageDelta = z.object({
  delta: z.object({ stop_reason: z.string().nullish() }),
  usage: partialUsage.nullish(),
});
const jsonDelta = z.object({ partial_json: z.string() });

type AnthropicUsage = Partial<z.infer<typeof usageSchema>>;

function tokenUsage(usage: AnthropicUsage) {
  const prompt_tokens = usage.input_tokens == null ? undefined : usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const completion_tokens = usage.output_tokens;
  const hasCacheDetails = usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null;
  return {
    prompt_tokens, completion_tokens, total_tokens: prompt_tokens == null || completion_tokens == null ? undefined : prompt_tokens + completion_tokens,
    ...(hasCacheDetails ? {
      prompt_tokens_details: {
        ...(usage.cache_read_input_tokens != null ? { cached_tokens: usage.cache_read_input_tokens } : {}),
        ...(usage.cache_creation_input_tokens != null ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}),
      },
    } : {}),
  };
}

function finishReason(reason: string) {
  switch (reason) {
    case "end_turn":
    case "stop_sequence": return "stop";
    case "tool_use": return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded": return "length";
    case "refusal": return "content_filter";
    default: throw new UpstreamError();
  }
}

function streamAnthropic({ input, created }: ProviderCall): EventMapper {
  let message: { id: string; usage: AnthropicUsage } | undefined;
  let finished = false;
  const toolIndexes = new Map<string, number>();
  const tools = new Map<number, { index: number; hasArguments: boolean }>();

  function chunk(delta: object, reason: string | null = null) {
    if (!message) throw new UpstreamError();
    return { chunks: [{
      id: message.id, object: "chat.completion.chunk", created, model: input.model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    }] };
  }

  return ({ data, event }) => {
    const payload: unknown = JSON.parse(data);
    checkPayloadError(payload, event);
    if (!isRecord(payload) || typeof payload.type !== "string") throw new UpstreamError();
    switch (payload.type) {
      case "message_start": {
        if (message) throw new UpstreamError();
        message = messageStart.parse(payload.message);
        return { ...chunk({ role: "assistant", content: "" }), usage: tokenUsage(message.usage) };
      }
      case "content_block_start": {
        const { index, content_block } = blockStart.parse(payload);
        if (content_block.type === "text") {
          const { text } = textSchema.parse(content_block);
          if (text) return chunk({ content: text });
        } else if (content_block.type === "thinking") {
          const { thinking } = thinkingSchema.parse(content_block);
          if (thinking) return chunk({ reasoning_content: thinking });
        } else if (content_block.type === "tool_use") {
          const tool = toolUseSchema.parse(content_block);
          const args = Object.keys(tool.input).length ? JSON.stringify(tool.input) : "";
          const toolIndex = toolIndexes.get(tool.id) ?? toolIndexes.size;
          toolIndexes.set(tool.id, toolIndex);
          tools.set(index, { index: toolIndex, hasArguments: args !== "" });
          return chunk({ tool_calls: [{
            index: toolIndex, id: tool.id, type: "function", function: { name: tool.name, arguments: args },
          }] });
        }
        break;
      }
      case "content_block_delta": {
        const { index, delta } = blockDelta.parse(payload);
        if (delta.type === "text_delta") return chunk({ content: textSchema.parse(delta).text });
        if (delta.type === "thinking_delta") return chunk({ reasoning_content: thinkingSchema.parse(delta).thinking });
        if (delta.type === "input_json_delta") {
          const tool = tools.get(index);
          if (!tool) throw new UpstreamError();
          const { partial_json } = jsonDelta.parse(delta);
          if (!partial_json) break;
          tool.hasArguments = true;
          return chunk({ tool_calls: [{ index: tool.index, function: { arguments: partial_json } }] });
        }
        break;
      }
      case "content_block_stop": {
        const { index } = blockStop.parse(payload);
        const tool = tools.get(index);
        tools.delete(index);
        if (tool && !tool.hasArguments) {
          return chunk({ tool_calls: [{ index: tool.index, function: { arguments: "{}" } }] });
        }
        break;
      }
      case "message_delta": {
        if (!message) throw new UpstreamError();
        const { delta, usage } = messageDelta.parse(payload);
        message.usage = { ...message.usage, ...usage };
        const totals = usage ? tokenUsage(message.usage) : undefined;
        if (delta.stop_reason && !finished) {
          finished = true;
          return { ...chunk({}, finishReason(delta.stop_reason)), usage: totals };
        }
        return { chunks: [], usage: totals };
      }
      case "message_stop": {
        if (!message || tools.size) throw new UpstreamError();
        return { terminal: true, done: true, chunks: [] };
      }
    }
    // Pings, signatures, redacted thinking, and new optional events are not chat deltas.
  };
}

export function inspectAnthropicStream(): NativeFrameInspector {
  let usage: AnthropicUsage | undefined;
  return ({ data, event }) => {
    let payload: unknown;
    try { payload = JSON.parse(data); } catch { throw new UpstreamError(); }
    checkPayloadError(payload, event);
    if (!isRecord(payload)) throw new UpstreamError();
    switch (payload.type ?? event) {
      case "ping": return;
      case "message_start":
        usage = partialUsage.safeParse(isRecord(payload.message) ? payload.message.usage : undefined).data ?? {};
        break;
      case "message_delta": {
        const delta = partialUsage.safeParse(payload.usage).data;
        if (delta) usage = { ...usage, ...delta };
        break;
      }
      case "message_stop": return { terminal: true };
    }
    return { usage: usage && tokenUsage(usage), chars: outputLength(payload.delta ?? payload.content_block) };
  };
}

export const anthropic: ProviderAdapter = {
  observeNativeStream: inspectAnthropicStream,
  models(apiKey) {
    return {
      url: "https://api.anthropic.com/v1/models",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    };
  },

  request({ input, upstreamModel, nativeMessages, maxOutputTokens, supportsReasoning }, apiKey) {
    const maxTokens = input.max_completion_tokens ?? input.max_tokens;
    if (nativeMessages) return {
      url: "https://api.anthropic.com/v1/messages",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", ...(nativeMessages.beta ? { "anthropic-beta": nativeMessages.beta } : {}) },
      body: { ...nativeMessages.body, model: upstreamModel, max_tokens: maxTokens ?? nativeMessages.body.max_tokens,
        output_config: supportsReasoning === false ? undefined : nativeMessages.body.output_config,
        thinking: supportsReasoning === false ? undefined : nativeMessages.body.thinking },
    };
    if (input.temperature != null && input.temperature > 1) throw new UpstreamError(400);
    const conversation = convertMessages(input);
    const effort = supportsReasoning === false ? undefined : input.reasoning_effort;
    const adaptive = effort && effort !== 'none' && effort !== 'default';
    const stop = typeof input.stop === "string" ? [input.stop] : input.stop ?? undefined;
    return {
      url: "https://api.anthropic.com/v1/messages",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: {
        model: upstreamModel, ...conversation, ...convertTools(input), stream: input.stream ?? false,
        ...(adaptive ? { thinking: { type: 'adaptive' }, output_config: { effort } }
          : effort === 'none' ? { thinking: { type: 'disabled' } } : {}),
        max_tokens: maxTokens ?? Math.min(1024, maxOutputTokens ?? Infinity),
        temperature: adaptive ? undefined : input.temperature ?? undefined, top_p: adaptive ? undefined : input.top_p ?? undefined, stop_sequences: stop,
      },
    };
  },

  nativeMessages(body, { input }) {
    checkPayloadError(body);
    const message = messageResponse.parse(body);
    const raw = body as Record<string, unknown>;
    return { body: { ...raw, model: input.model, role: "assistant", stop_sequence: raw.stop_sequence ?? null }, usage: tokenUsage(message.usage) };
  },

  completion(body, { input, created }) {
    checkPayloadError(body);
    const message = messageResponse.parse(body);
    const text = message.content.filter(({ type }) => type === "text").map((block) => textSchema.parse(block).text).join("");
    const reasoning = message.content.filter(({ type }) => type === "thinking").map((block) => thinkingSchema.parse(block).thinking).join("");
    const tool_calls = message.content.filter(({ type }) => type === "tool_use").map((block) => {
      const tool = toolUseSchema.parse(block);
      return { id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } };
    });
    return {
      id: message.id, object: "chat.completion", created, model: input.model,
      choices: [{ index: 0, finish_reason: finishReason(message.stop_reason), message: {
        role: "assistant", content: text || null, ...(tool_calls.length ? { tool_calls } : {}),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      } }],
      usage: tokenUsage(message.usage),
    };
  },

  stream: streamAnthropic,
};
