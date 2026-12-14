import { expect, it } from "vitest";
import { executeProvider } from "../src/providers/execute";
import { openai } from "../src/providers/openai";

it("uploads the prompt but gives the streaming mapper only response metadata", async () => {
  const content = "a".repeat(920000);
  let projected: unknown;
  const response = await executeProvider({ ...openai, stream(call) {
    projected = call;
    return openai.stream(call);
  } }, {
    input: { model: "alias", messages: [{ role: "user", content }], stream: true, parallel_tool_calls: false },
    created: 1, upstreamModel: "actual",
  }, "fixture", new AbortController().signal, {
    transport: async (_, init) => {
      expect(JSON.parse(String(init.body)).messages[0].content).toBe(content);
      const data = { id: "r", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  expect(await response.text()).toContain('"model":"alias"');
  expect(projected).toEqual({ created: 1, upstreamModel: "actual", input: { model: "alias", parallel_tool_calls: false, messages: [] } });
});
