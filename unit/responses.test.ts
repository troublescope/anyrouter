import { expect, it } from "vitest";
import { responsesStream, responsesToCompletion, toResponsesBody } from "../src/providers/responses";
import type { ProviderCall } from "../src/providers/types";

const call: ProviderCall = { created: 1, upstreamModel: "real", input: { model: "alias", stream: true,
  messages: [{ role: "system", content: "instructions" }, { role: "user", content: "hello" }],
  max_tokens: 32, temperature: 0, top_p: 0.9, tools: [{ type: "function", function: { name: "lookup" } }],
  tool_choice: { type: "function", function: { name: "lookup" } } } };
const item = { type: "function_call", id: "it", call_id: "call", name: "lookup" };
const usage = { input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } };
const event = (type: string, data = {}) => ({ event: type, data: JSON.stringify(data), id: undefined });

it("maps instructions, limits, sampling and named tool choice", () => {
  expect(toResponsesBody(call.input, "real")).toMatchObject({ instructions: "instructions", model: "real", stream: true,
    input: [{ role: "user", content: "hello" }], temperature: 0, top_p: 0.9, max_output_tokens: 32,
    tools: [{ type: "function", name: "lookup" }], tool_choice: { type: "function", name: "lookup" } });
});
it("returns tool calls and cached usage under the client alias", () => {
  expect(responsesToCompletion({ object: "response", id: "r", output: [item], usage }, call)).toMatchObject({ model: "alias",
    choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "call" }] } }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } } });
});
it("waits for output, links argument deltas and terminates with usage", () => {
  const map = responsesStream(call);
  expect(map(event("response.created", { response: { id: "r" } }))).toBeUndefined();
  expect(map(event("response.output_item.added", { item }))?.chunks.at(-1)).toMatchObject({ id: "r", model: "alias" });
  expect(map(event("response.function_call_arguments.delta", { item_id: "it", delta: "{}" }))?.chunks[0])
    .toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] });
  expect(map(event("response.completed", { response: { usage } }))).toMatchObject({ terminal: true, done: true, usage: { total_tokens: 7 } });
});
it("does not report provider failures as successful completion", () => {
  expect(responsesStream(call)(event("response.failed"))?.terminal).toBe(false);
  expect(() => responsesToCompletion({ error: { type: "rate_limit_error" } }, call)).toThrow(/429/);
});
