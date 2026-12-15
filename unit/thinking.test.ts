import { expect, it } from "vitest";
import { geminiSchema, geminiToChat } from "../src/api/gemini-input";
import { messagesSchema, messagesToChat } from "../src/api/messages-input";

const messages = (thinking: object) => messagesToChat(messagesSchema.parse({
  model: "alias", max_tokens: 32, messages: [{ role: "user", content: "hi" }], thinking,
}));

it("maps Anthropic thinking onto reasoning_effort for translated targets", () => {
  expect(messages({ type: "disabled" }).reasoning_effort).toBe("none");
  expect(messages({ type: "enabled", budget_tokens: 1024 }).reasoning_effort).toBe("low");
  expect(messages({ type: "enabled", budget_tokens: 8192 }).reasoning_effort).toBe("medium");
  expect(messages({ type: "enabled", budget_tokens: 32768 }).reasoning_effort).toBe("high");
  expect(messages({ type: "adaptive" }).reasoning_effort).toBeUndefined();
  expect(messagesToChat(messagesSchema.parse({
    model: "alias", max_tokens: 32, messages: [{ role: "user", content: "hi" }],
  })).reasoning_effort).toBeUndefined();
});

it("maps Gemini thinkingConfig budgets onto reasoning_effort", () => {
  const chat = (thinkingBudget: number) => geminiToChat(geminiSchema.parse({
    contents: [{ parts: [{ text: "hi" }] }],
    generationConfig: { thinkingConfig: { thinkingBudget, includeThoughts: true } },
  }), "alias");
  expect(chat(0).reasoning_effort).toBe("none");
  expect(chat(2048).reasoning_effort).toBe("low");
  expect(chat(8192).reasoning_effort).toBe("medium");
  expect(chat(24576).reasoning_effort).toBe("high");
  expect(chat(-1).reasoning_effort).toBeUndefined();
});
