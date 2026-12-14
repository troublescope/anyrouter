import { expect, it } from "vitest";
import { promptCacheKey } from "../src/affinity";
import type { ChatRequest } from "../src/api/chat-schema";

it("preserves ordinary prefix bytes and ignores follow-up messages", () => {
  const system = { role: "developer", content: "instructions" } as const;
  const firstTurn = { role: "user", content: "hi" } as const;
  expect(promptCacheKey({ model: "a", messages: [system, firstTurn, { role: "user", content: "x".repeat(900000) }] }))
    .toBe(JSON.stringify({ model: "a", tools: null, system: [system], firstTurn }));
});

it("bounds affinity across long text and multipart inputs without changing the prompt", () => {
  const text = "a".repeat(920000);
  const request: ChatRequest = { model: "a", messages: [{ role: "system", content: text }, { role: "user", content: "one" }] };
  const seed = promptCacheKey(request);
  expect(seed.length).toBeLessThan(4096);
  expect(request.messages[0]?.content).toBe(text);
  request.messages[1] = { role: "user", content: "two" };
  expect(promptCacheKey(request)).not.toBe(seed);
  request.messages = [{ role: "user", content: Array(5000).fill({ type: "text", text: "chunk" }) }];
  expect(promptCacheKey(request).length).toBeLessThan(4096);
});
