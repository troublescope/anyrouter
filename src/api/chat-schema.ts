import { z } from "zod";

const cacheControl = z.looseObject({ type: z.string().min(1) });
const textPart = z.object({ type: z.literal("text"), text: z.string(), cache_control: cacheControl.optional() });
const content = z.union([z.string(), z.array(textPart).min(1)]);
const imagePart = z.object({
  type: z.literal("image_url"),
  image_url: z.object({ url: z.string().min(1), detail: z.enum(["auto", "low", "high"]).optional() }),
  cache_control: cacheControl.optional(),
});
const userContent = z.union([z.string(), z.array(z.discriminatedUnion("type", [textPart, imagePart])).min(1)]);
const functionName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const toolCallId = z.string().min(1).max(256);
const functionCall = z.object({
  id: toolCallId,
  type: z.literal("function"),
  function: z.object({ name: functionName, arguments: z.string() }),
});
const tool = z.object({
  type: z.literal("function"),
  cache_control: cacheControl.optional(),
  function: z.object({
    name: functionName,
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullish(),
    cache_control: cacheControl.optional(),
  }),
});
const toolChoice = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({ type: z.literal("function"), function: z.object({ name: functionName }) }),
]);
export const toolResultInfo = Symbol("toolResultInfo");
interface ToolResultInfo {
  isError?: boolean;
  // Protocol converters can retain the source parts for opaque-content checks and mirror
  // a successful shortening into a native request. Symbols are never serialized upstream.
  parts?: readonly { text: string; cache_control?: unknown }[];
  skip?: boolean;
  prefix?: string;
  updateNative?: (text: string) => void;
}

const toolMessage = z.object({
  role: z.literal("tool"), content, tool_call_id: toolCallId, cache_control: cacheControl.optional(),
  is_error: z.boolean().optional(),
}).transform(({ is_error, ...msg }): typeof msg & { [toolResultInfo]?: ToolResultInfo } =>
  is_error ? { ...msg, [toolResultInfo]: { isError: true } } : msg);

const message = z.discriminatedUnion("role", [
  z.object({ role: z.enum(["system", "developer"]), content, cache_control: cacheControl.optional() }),
  z.object({ role: z.literal("user"), content: userContent, cache_control: cacheControl.optional() }),
  z.object({
    role: z.literal("assistant"),
    content: content.nullish(),
    refusal: z.string().nullish(),
    tool_calls: z.array(functionCall).optional(),
    cache_control: cacheControl.optional(),
  }),
  toolMessage,
]);

export const chatSchema = z.object({
  model: z.string().min(1).max(200),
  messages: z.array(message).min(1),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).nullish(),
  tools: z.array(tool).min(1).max(128).optional(),
  tool_choice: toolChoice.optional(),
  parallel_tool_calls: z.boolean().optional(),
  max_tokens: z.int().positive().optional(),
  max_completion_tokens: z.int().positive().optional(),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  frequency_penalty: z.number().min(-2).max(2).nullish(),
  presence_penalty: z.number().min(-2).max(2).nullish(),
  seed: z.int().nullish(),
  user: z.string().max(256).nullish(),
  reasoning_effort: z.string().max(64).nullish(),
  reasoning: z.object({ effort: z.string().max(64).nullish() }).nullish(),
  verbosity: z.string().max(64).nullish(),
  response_format: z.record(z.string(), z.unknown()).nullish(),
  store: z.boolean().nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  stop: z.union([z.string(), z.array(z.string()).min(1).max(4)]).nullish(),
  n: z.literal(1).nullish(),
  search: z.enum(["auto", "native", "off"]).optional(),
}).superRefine((input, ctx) => {
  if (input.stream_options && !input.stream) {
    ctx.addIssue({ code: "custom", path: ["stream_options"], message: "stream_options requires stream=true" });
  }
  const names = new Set(input.tools?.map(({ function: fn }) => fn.name));
  if (input.tools && names.size !== input.tools.length) {
    ctx.addIssue({ code: "custom", path: ["tools"], message: "Tool names must be unique" });
  }
  if (input.tool_choice === "required" && !names.size ||
      typeof input.tool_choice === "object" && !names.has(input.tool_choice.function.name)) {
    ctx.addIssue({ code: "custom", path: ["tool_choice"], message: "Selected function tools must be declared in tools" });
  }
}).transform((input) => {
  if (input.max_completion_tokens !== undefined) delete input.max_tokens;
  const { reasoning, ...chat } = input;
  if (chat.reasoning_effort == null && reasoning?.effort) chat.reasoning_effort = reasoning.effort;
  return chat;
});

export type ChatRequest = z.infer<typeof chatSchema>;

/** Anthropic/Gemini thinking budgets mapped onto the OpenAI effort scale. */
export function reasoningEffortFromBudget(budgetTokens: number): string {
  return budgetTokens <= 0 ? "none" : budgetTokens < 4096 ? "low" : budgetTokens < 16384 ? "medium" : "high";
}
