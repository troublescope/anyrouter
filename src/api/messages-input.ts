import { z } from "zod";
import { reasoningEffortFromBudget, toolResultInfo, type ChatRequest } from "./chat-schema";

const cache_control = z.looseObject({ type: z.string().min(1) }).optional();
const text = z.object({ type: z.literal("text"), text: z.string(), cache_control });
const image = z.object({
  type: z.literal("image"),
  source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("base64"), media_type: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]), data: z.string().min(1) }),
    z.object({ type: z.literal("url"), url: z.url({ protocol: /^https?$/ }) }),
  ]),
  cache_control,
});
const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const toolId = z.string().min(1).max(256);
const toolUse = z.object({ type: z.literal("tool_use"), id: toolId, name: toolName, input: z.record(z.string(), z.unknown()), cache_control });
const toolResult = z.object({
  type: z.literal("tool_result"), tool_use_id: toolId, is_error: z.boolean().optional(), cache_control,
  content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, image]))]).optional(),
});
const thinkingBlock = z.object({ type: z.literal("thinking"), thinking: z.string(), signature: z.string().optional() });
const redactedThinking = z.object({ type: z.literal("redacted_thinking"), data: z.string() });
const message = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, image, toolResult])).min(1)]) }),
  z.object({ role: z.literal("assistant"), content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, toolUse, thinkingBlock, redactedThinking])).min(1)]) }),
]);
const thinking = z.discriminatedUnion("type", [
  z.object({ type: z.literal("enabled"), budget_tokens: z.int().positive() }),
  z.object({ type: z.literal("adaptive"), display: z.enum(["summarized", "omitted"]).optional() }),
  z.object({ type: z.literal("disabled") }),
]).optional();

const choiceFlags = { disable_parallel_tool_use: z.boolean().optional() };
export const countTokensSchema = z.object({
  model: z.string().min(1).max(200),
  system: z.union([z.string(), z.array(text)]).optional(),
  messages: z.array(message).min(1),
  tools: z.array(z.object({
    name: toolName, description: z.string().optional(), input_schema: z.record(z.string(), z.unknown()),
    strict: z.boolean().optional(), cache_control,
  })).max(128).optional(),
  tool_choice: z.discriminatedUnion("type", [
    z.object({ type: z.literal("auto"), ...choiceFlags }),
    z.object({ type: z.literal("any"), ...choiceFlags }),
    z.object({ type: z.literal("tool"), name: toolName, ...choiceFlags }),
    z.object({ type: z.literal("none") }),
  ]).optional(),
  thinking,
  output_config: z.object({ effort: z.string().min(1).max(64) }).optional(),
});
export const messagesSchema = countTokensSchema.extend({
  max_tokens: z.int().positive(),
  temperature: z.number().min(0).max(1).optional(),
  stop_sequences: z.array(z.string()).optional(),
  stream: z.boolean().optional(),
}).refine(({ tool_choice, tools }) => tool_choice?.type !== "tool" || tools?.some(({ name }) => name === tool_choice.name), {
  path: ["tool_choice"], message: "Selected tool must be declared in tools",
});

type MessagesInput = z.infer<typeof messagesSchema>;
export interface NativeMessagesRequest {
  body: MessagesInput;
  beta?: string;
}

const forwardedBetas = new Set(["interleaved-thinking-2025-05-14", "context-1m-2025-08-07"]);

export function nativeMessagesRequest(body: MessagesInput, beta: string | undefined): NativeMessagesRequest {
  return {
    beta: beta?.split(",").map((token) => token.trim()).filter((token) => forwardedBetas.has(token)).join(",") || undefined,
    body: { ...body, messages: body.messages.map((item) => {
      if (item.role !== "assistant" || typeof item.content === "string") return item;
      // Translated providers cannot supply an Anthropic signature. Do not send unsigned thinking back upstream.
      const content = item.content.filter((part) => part.type !== "thinking" || part.signature);
      return content.length ? { ...item, content } : { ...item, content: "" };
    }).filter((item) => item.content !== "") },
  };
}

function toPart(block: z.infer<typeof text> | z.infer<typeof image>) {
  if (block.type === "text") return { type: "text" as const, text: block.text };
  const source = block.source;
  const url = source.type === "url" ? source.url : `data:${source.media_type};base64,${source.data}`;
  return { type: "image_url" as const, image_url: { url } };
}

export function messagesToChat(input: MessagesInput): ChatRequest {
  const messages: ChatRequest["messages"] = [];
  if (input.system && input.system.length) {
    messages.push({ role: "system", content: typeof input.system === "string" ? input.system : input.system.map(({ text }) => ({ type: "text", text })) });
  }
  for (const message of input.messages) {
    if (typeof message.content === "string") {
      messages.push({ role: message.role, content: message.content });
    } else if (message.role === "assistant") {
      const content = [];
      const tool_calls = [];
      for (const block of message.content) {
        if (block.type === "text") content.push({ type: "text" as const, text: block.text });
        if (block.type === "tool_use") tool_calls.push({ id: block.id, type: "function" as const,
          function: { name: block.name, arguments: JSON.stringify(block.input) } });
      }
      if (content.length || tool_calls.length) messages.push({ role: "assistant", content: content.length ? content : null,
        ...(tool_calls.length ? { tool_calls } : {}) });
    } else {
      const content: ReturnType<typeof toPart>[] = [];
      for (const block of message.content) {
        if (block.type !== "tool_result") {
          content.push(toPart(block));
        } else {
          const prefix = block.is_error ? "Tool error: " : "";
          const parts: z.infer<typeof text>[] = [];
          let hasImage = false;
          let result = prefix;
          if (typeof block.content === "string") result += block.content;
          else for (const part of block.content ?? []) {
            if (part.type === "text") parts.push(part);
            else { hasImage = true; content.push(toPart(part)); }
          }
          if (parts.length) result += parts.map(({ text }) => text).join("");
          // OpenAI tool messages are text-only; route result images with the following user content.
          messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: result, [toolResultInfo]: {
            isError: block.is_error, skip: hasImage, parts, prefix,
            // The native request shares these parsed user blocks. Keep the native format and is_error.
            updateNative(next) {
              if (typeof block.content === "string") block.content = next;
              else if (parts.length) block.content = [{ ...parts.at(-1)!, text: next }];
            },
          } });
        }
      }
      if (content.length) messages.push({ role: "user", content });
    }
  }
  const choice = input.tool_choice;
  return {
    model: input.model, messages, stream: input.stream, max_tokens: input.max_tokens,
    temperature: input.temperature, stop: input.stop_sequences?.length ? input.stop_sequences : undefined,
    tools: input.tools?.length ? input.tools.map((tool) => ({ type: "function", function: {
      name: tool.name, description: tool.description, parameters: tool.input_schema, strict: tool.strict,
    } })) : undefined,
    tool_choice: choice?.type === "tool" ? { type: "function", function: { name: choice.name } }
      : choice?.type === "any" ? "required" : choice?.type,
    parallel_tool_calls: choice && "disable_parallel_tool_use" in choice && choice.disable_parallel_tool_use !== undefined
      ? !choice.disable_parallel_tool_use : undefined,
    // Translated targets have no token budget knob: enabled maps onto the effort scale,
    // disabled turns reasoning off, and adaptive keeps the provider default.
    reasoning_effort: input.thinking?.type === "disabled" ? "none"
      : input.output_config?.effort ?? (input.thinking?.type === "enabled" ? reasoningEffortFromBudget(input.thinking.budget_tokens) : undefined),
  };
}

export function estimateInputTokens(input: z.infer<typeof countTokensSchema>) {
  let chars = typeof input.system === "string" ? input.system.length : input.system?.reduce((n, block) => n + block.text.length, 0) ?? 0;
  const imageChars = ({ source }: z.infer<typeof image>) => source.type === "base64" ? source.data.length : source.url.length;
  for (const message of input.messages) {
    if (typeof message.content === "string") {
      chars += message.content.length;
      continue;
    }
    for (const block of message.content) {
      switch (block.type) {
        case "text": chars += block.text.length; break;
        case "image": chars += imageChars(block); break;
        case "thinking": chars += block.thinking.length; break;
        case "redacted_thinking": chars += block.data.length; break;
        case "tool_use": chars += block.name.length + JSON.stringify(block.input).length; break;
        case "tool_result":
          if (typeof block.content === "string") chars += block.content.length;
          else for (const part of block.content ?? []) chars += part.type === "text" ? part.text.length : imageChars(part);
          break;
      }
    }
  }
  if (input.tools?.length) chars += JSON.stringify(input.tools).length;
  return Math.max(1, Math.ceil(chars / 4));
}
