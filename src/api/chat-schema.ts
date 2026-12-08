import { z } from "zod";

const cacheControl = z.looseObject({ type: z.string().min(1) });
const textPart = z.strictObject({ type: z.literal("text"), text: z.string(), cache_control: cacheControl.optional() });
const content = z.union([z.string(), z.array(textPart).min(1)]);
const functionName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const toolCallId = z.string().min(1).max(256);
const functionCall = z.strictObject({
  id: toolCallId,
  type: z.literal("function"),
  function: z.strictObject({ name: functionName, arguments: z.string() }),
});
const tool = z.strictObject({
  type: z.literal("function"),
  cache_control: cacheControl.optional(),
  function: z.strictObject({
    name: functionName,
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullish(),
    cache_control: cacheControl.optional(),
  }),
});
const toolChoice = z.union([
  z.enum(["none", "auto", "required"]),
  z.strictObject({ type: z.literal("function"), function: z.strictObject({ name: functionName }) }),
]);
const message = z.discriminatedUnion("role", [
  z.object({ role: z.enum(["user", "system", "developer"]), content, cache_control: cacheControl.optional() }),
  z.object({
    role: z.literal("assistant"),
    content: content.nullish(),
    refusal: z.string().nullish(),
    tool_calls: z.array(functionCall).optional(),
    cache_control: cacheControl.optional(),
  }),
  z.object({ role: z.literal("tool"), content, tool_call_id: toolCallId, cache_control: cacheControl.optional() }),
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
  if (input.max_tokens && input.max_completion_tokens) {
    ctx.addIssue({ code: "custom", path: ["max_completion_tokens"], message: "Set only one token limit" });
  }
  const names = new Set(input.tools?.map(({ function: fn }) => fn.name));
  if (input.tools && names.size !== input.tools.length) {
    ctx.addIssue({ code: "custom", path: ["tools"], message: "Tool names must be unique" });
  }
  if (input.tool_choice === "required" && !names.size ||
      typeof input.tool_choice === "object" && !names.has(input.tool_choice.function.name)) {
    ctx.addIssue({ code: "custom", path: ["tool_choice"], message: "Selected function tools must be declared in tools" });
  }
});

export type ChatRequest = z.infer<typeof chatSchema>;
