import { describe, expect, it, vi } from "vitest";
import { chatSchema } from "../src/api/chat-schema";
import { applyTokenSaver, compressToolText, DEFAULT_TOKEN_SAVER_SETTINGS } from "../src/token-saver";
import { brokenToolJson, cleanedToolOutput, codingTranscript, encodedToolOutput, noisyToolOutput,
  prettyToolJson, toolList, toolRound, toolStack } from "./token-saver-fixtures";

const settings = DEFAULT_TOKEN_SAVER_SETTINGS;
const compress = (text: string, recent = true, isError = false) => compressToolText(text, settings, { recent, isError });

describe("Token Saver rules", () => {
  it("cleans ANSI, CRLF, progress, blank lines, trailing space and consecutive repeats", () => {
    expect(compress(noisyToolOutput)).toBe(cleanedToolOutput);
    expect(compress(noisyToolOutput.slice(0, 2047))).toBe(noisyToolOutput.slice(0, 2047));
  });

  it("caps head/tail and counts omitted lines; caps individual lines including their marker", () => {
    const list = toolList();
    expect(compress(list).length).toBeLessThanOrEqual(16_384);
    const old = compress(list, false);
    expect(old.length).toBeLessThanOrEqual(2_048);
    expect(old.startsWith("entry 0000")).toBe(true);
    expect(old.endsWith("src/module-899/feature.ts")).toBe(true);
    expect(old).toContain(`[anyrouter: ${900 - old.split("\n").length + 1} lines omitted]`);
    const filenames = Array.from({ length: 1000 }, (_, i) => `file_${i}`).join("\n");
    expect(compress(filenames, false)).toContain("lines omitted]");
    const line = compress("item: " + "🙂 ".repeat(3000));
    expect(line.length).toBeLessThanOrEqual(2000);
    expect(line).toMatch(/\[anyrouter: \d+ chars omitted\]$/);
    expect(line).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it("keeps parallel results in the same turn and applies the larger error cap even in old turns", () => {
    const list = toolList();
    const input = chatSchema.parse({ model: "dev", messages: [
      ...toolRound("old", list, toolStack), ...toolRound("previous", list), ...toolRound("latest", list, list),
    ].map((message) => message.role === "tool" && message.tool_call_id === "old-1" ? { ...message, is_error: true } : message) });
    applyTokenSaver(input, settings);
    const results = input.messages.filter((msg) => msg.role === "tool").map((msg) => msg.content);
    expect(results).toEqual([compress(list, false), toolStack, compress(list), compress(list), compress(list)]);
    const longError = compress(`Error: start\n${toolList(1500)}\n    at end (main.ts:5)`, false, true);
    expect(longError.length).toBeLessThanOrEqual(32_768);
    expect(longError.length).toBeGreaterThan(31_000);
    expect(longError).toMatch(/^Error: start[\s\S]*\[anyrouter: \d+ lines omitted\][\s\S]*at end \(main\.ts:5\)$/);
  });

  it("minifies only valid JSON without changing values or number lexemes", () => {
    const json = compress(prettyToolJson);
    expect(json).not.toBe(prettyToolJson);
    expect(JSON.parse(json)).toStrictEqual(JSON.parse(prettyToolJson));
    expect(json).toContain("1e400");
    expect(json).toContain("-0");
    expect(compress(brokenToolJson)).toBe(brokenToolJson);
  });

  it("preserves encoded and binary-looking content, including mixed text blocks", () => {
    for (const text of [encodedToolOutput, encodedToolOutput.match(/.{1,76}/g)!.join("\r\n"),
      `data:image/png;base64,${encodedToolOutput}`, `${toolList()}\0binary-tail`]) {
      expect(compress(text, false)).toBe(text);
    }
    const input = chatSchema.parse({ model: "dev", messages: [{ role: "tool", tool_call_id: "binary", content: [
      { type: "text", text: "Image:" }, { type: "text", text: encodedToolOutput },
    ] }] });
    expect(applyTokenSaver(input, settings).savedChars).toBe(0);
    const source = toolList();
    const multipart = chatSchema.parse({ model: "dev", messages: [{ role: "tool", tool_call_id: "list",
      content: source.match(/[\s\S]{1,1000}/g)!.map((text) => ({ type: "text", text })),
    }] });
    applyTokenSaver(multipart, settings);
    expect(multipart.messages[0]!.content).toEqual([{ type: "text", text: compress(source) }]);
  });

  it("only cleans a large diff, even when it is old and includes an oversized line", () => {
    const diff = `diff --git a/file b/file\n@@ -1 +1 @@\n+${"added text ".repeat(600)}done`;
    expect(compress(diff + " \t\r\n", false)).toBe(diff);
  });

  it("counts a rule failure and leaves that result unchanged without blocking siblings", () => {
    const input = chatSchema.parse({ model: "dev", messages: toolRound("exception", prettyToolJson, noisyToolOutput) });
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text === prettyToolJson) throw new Error("mock rule failure");
      return parse(text, reviver);
    });
    try {
      expect(applyTokenSaver(input, settings)).toMatchObject({ failures: 1, savedChars: noisyToolOutput.length - cleanedToolOutput.length });
      expect(input.messages[1]!.content).toBe(prettyToolJson);
      expect(input.messages[2]!.content).toBe(cleanedToolOutput);
    } finally { spy.mockRestore(); }
  });

  it("measures savings on a coding-agent transcript", () => {
    const outputs = codingTranscript();
    const input = chatSchema.parse({ model: "dev", messages: outputs.flatMap((text, i) => toolRound(`cmd-${i}`, text)) });
    const original = outputs.reduce((sum, text) => sum + text.length, 0);
    const { savedChars, savedTokens } = applyTokenSaver(input, settings);
    expect(input.messages[1]!.content).toBe(outputs[0]);
    expect(savedChars).toBeGreaterThan(0);
    console.log(`Token Saver sample (git diff, grep, ls, npm install): ${original} → ${original - savedChars} chars (${savedChars} saved; ~${savedTokens} tokens)`);
  });
});
