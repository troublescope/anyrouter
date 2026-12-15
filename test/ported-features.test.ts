import { describe, expect, it } from "vitest";
import { geminiToChat, geminiSchema, estimateGeminiTokens } from "../src/api/gemini-input";
import { geminiOutput } from "../src/api/gemini-output";
import { buildSocks5ConnectRequest } from "../src/net/proxy";
import { parseProxyUrl, proxyLabel, readProxyConfig, resolveProxy } from "../src/net/proxy-config";
import { parseAllowedModels, toModelOutput } from "../src/storage";
import { parseProxyEnvelope, resolveTargetProxy } from "../src/net/target-proxy";
import { encryptCredential } from "../src/credentials";
import { validatePublicUrl } from "../src/firecrawl";

describe("proxy URL parsing", () => {
  it("parses http, https, socks5 and trojan URLs with defaults", () => {
    expect(parseProxyUrl("http://127.0.0.1:3128")).toEqual({ kind: "http", host: "127.0.0.1", port: 3128, tls: false, username: undefined, password: undefined });
    expect(parseProxyUrl("https://user:pass@proxy.example.com")).toMatchObject({ kind: "http", tls: true, port: 443, username: "user" });
    expect(parseProxyUrl("socks5://127.0.0.1")).toMatchObject({ kind: "socks5", port: 1080 });
    expect(parseProxyUrl("trojan://secret@example.com:8443?sni=cdn.example.com&allowInsecure=1")).toEqual({
      kind: "trojan", host: "example.com", port: 8443, password: "secret", sni: "cdn.example.com", allowInsecure: true,
    });
  });

  it("rejects unsupported schemes and trojan URLs without a password", () => {
    expect(() => parseProxyUrl("ftp://127.0.0.1:21")).toThrow(/Unsupported proxy scheme/);
    expect(() => parseProxyUrl("trojan://example.com")).toThrow(/password as the userinfo/);
    expect(() => parseProxyUrl("http://127.0.0.1:99999")).toThrow(/Invalid port|not a valid URL/);
  });

  it("resolves per-secret_ref entries before the default and never labels credentials", () => {
    const set = readProxyConfig({
      PROVIDER_PROXIES: JSON.stringify({ "openai-primary": "socks5://u:p@127.0.0.1:1080" }),
      DEFAULT_PROXY_URL: "http://127.0.0.1:3128",
    });
    expect(resolveProxy(set, "openai-primary")?.kind).toBe("socks5");
    expect(resolveProxy(set, "other-ref")?.kind).toBe("http");
    expect(resolveProxy(null, "openai-primary")).toBeNull();
    expect(proxyLabel(parseProxyUrl("socks5://u:p@127.0.0.1:1080"))).toBe("socks5://127.0.0.1:1080");
    expect(() => readProxyConfig({ PROVIDER_PROXIES: "{nope" })).toThrow(/not valid JSON/);
  });

  it("builds SOCKS5 CONNECT frames for IPv4 and domain targets", () => {
    expect([...buildSocks5ConnectRequest("127.0.0.1", 443)]).toEqual([5, 1, 0, 1, 127, 0, 0, 1, 1, 187]);
    const domain = buildSocks5ConnectRequest("api.example.com", 8443);
    expect(domain[3]).toBe(3);
    expect(domain[4]).toBe("api.example.com".length);
    expect(domain.at(-2)).toBe(8443 >> 8);
    expect(domain.at(-1)).toBe(8443 & 0xff);
  });
});

describe("OpenRouter-shaped model output", () => {
  const base = { id: "openai/gpt-x", object: "model" as const, created: 123, owned_by: "openai" };

  it("falls back to the id as name and omits unknown fields", () => {
    expect(toModelOutput(base)).toEqual({ ...base, name: "openai/gpt-x" });
  });

  it("emits pricing per token, architecture, top_provider, and raw supported parameters", () => {
    const out = toModelOutput(base, {
      name: "OpenAI: GPT-X", description: "A model", contextLength: 128000,
      promptPricePerM: 0.15, completionPricePerM: 0.6, maxCompletionTokens: 16384,
      supportsTools: true, supportsVision: true, supportsReasoning: false,
      supportedParameters: ["tools", "temperature"],
    });
    expect(out.name).toBe("OpenAI: GPT-X");
    expect(out.description).toBe("A model");
    expect(out.context_length).toBe(128000);
    expect(out.pricing?.prompt).toBe("0.00000015");
    expect(out.pricing?.completion).toBe("0.0000006");
    expect(out.pricing?.request).toBe("0");
    expect(out.architecture).toEqual({ modality: "text+image->text", input_modalities: ["text", "image"], output_modalities: ["text"] });
    expect(out.top_provider).toEqual({ context_length: 128000, max_completion_tokens: 16384, is_moderated: false });
    expect(out.supported_parameters).toEqual(["tools", "temperature"]);
    expect(out.capabilities).toEqual({ tools: true, vision: true, reasoning: false });
  });

  it("synthesizes supported_parameters from known capabilities when the catalog lists none", () => {
    const out = toModelOutput(base, { contextLength: 32000, supportsTools: true, supportsReasoning: true });
    expect(out.supported_parameters).toContain("tools");
    expect(out.supported_parameters).toContain("reasoning");
    expect(out.supported_parameters).toContain("max_tokens");
    expect(out.pricing).toBeUndefined();
    expect(out.architecture?.input_modalities).toEqual(["text"]);
  });

  it("formats zero prices as 0", () => {
    expect(toModelOutput(base, { promptPricePerM: 0, completionPricePerM: 0 }).pricing?.prompt).toBe("0");
  });
});

describe("per-account proxy resolution", () => {
  const master = "FhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhY=";
  const envArg = { ADMIN_CREDENTIALS_KEY: master } as unknown as Env;

  it("parses stored envelopes and rejects corrupt ones", () => {
    expect(parseProxyEnvelope('{"iv":"a","ciphertext":"b"}')).toEqual({ iv: "a", ciphertext: "b" });
    expect(parseProxyEnvelope("not json")).toBeNull();
    expect(parseProxyEnvelope('{"iv":1}')).toBeNull();
    expect(parseProxyEnvelope(null)).toBeNull();
  });

  it("prefers the stored per-account proxy over env layers", async () => {
    const proxy = await encryptCredential(master, "acct-1:proxy", "socks5://u:p@127.0.0.1:1080");
    const set = readProxyConfig({ PROVIDER_PROXIES: JSON.stringify({ ref: "http://127.0.0.1:3128" }) });
    const resolved = await resolveTargetProxy(envArg, { account_id: "acct-1", secret_ref: "ref", proxy: JSON.stringify(proxy) }, set);
    expect(resolved).toMatchObject({ kind: "socks5", host: "127.0.0.1", port: 1080 });
  });

  it("falls back to the env secret map when nothing is stored, and ignores corrupt stored values", async () => {
    const set = readProxyConfig({ PROVIDER_PROXIES: JSON.stringify({ ref: "http://127.0.0.1:3128" }) });
    expect(await resolveTargetProxy(envArg, { account_id: "a", secret_ref: "ref", proxy: null }, set)).toMatchObject({ kind: "http", port: 3128 });
    expect(await resolveTargetProxy(envArg, { account_id: "a", secret_ref: "ref" }, set)).toMatchObject({ kind: "http" });
    const corrupt = await resolveTargetProxy(envArg, { account_id: "a", secret_ref: "ref", proxy: '{"iv":"bad","ciphertext":"bad"}' }, set);
    expect(corrupt).toMatchObject({ kind: "http", port: 3128 });
    const notJson = await resolveTargetProxy(envArg, { account_id: "a", secret_ref: "ref", proxy: "not-json" }, set);
    expect(notJson).toMatchObject({ kind: "http", port: 3128 });
  });
});

describe("router key model scope parsing", () => {
  it("parses null and arrays, and fails closed on corrupt values", () => {
    expect(parseAllowedModels(null)).toBeNull();
    expect(parseAllowedModels('["auto","gpt-5"]')).toEqual(["auto", "gpt-5"]);
    expect(parseAllowedModels("not json")).toEqual([]);
    expect(parseAllowedModels('{"a":1}')).toEqual([]);
    expect(parseAllowedModels('[1,"ok",null]')).toEqual(["ok"]);
  });
});

describe("public web-fetch URL validation", () => {
  it.each([
    "https://[::1]", "https://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]",
    "https://[::7f00:1]", "https://[fc00::1]", "https://[2002:7f00:1::1]",
  ])("rejects non-public IPv6 address %s", (url) => {
    expect(() => validatePublicUrl(url)).toThrow(/Private or local/);
  });

  it("allows a global-unicast IPv6 address", () => {
    expect(validatePublicUrl("https://[2606:4700:4700::1111]")).toBe("https://[2606:4700:4700::1111]/");
  });
});

describe("Gemini input conversion", () => {
  it("converts system instruction, history, tools and generation config", () => {
    const input = geminiSchema.parse({
      systemInstruction: { parts: [{ text: "Be terse." }] },
      contents: [
        { role: "user", parts: [{ text: "weather?" }] },
        { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Jakarta" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { temp: 31 } } }] },
      ],
      tools: [{ functionDeclarations: [{ name: "get_weather", description: "Get weather", parameters: { type: "object" } }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] } },
      generationConfig: { temperature: 0.2, maxOutputTokens: 128, stopSequences: ["END"] },
    });
    const chat = geminiToChat(input, "gemini-test");
    expect(chat.model).toBe("gemini-test");
    expect(chat.messages[0]).toEqual({ role: "system", content: "Be terse." });
    expect(chat.messages[1]).toEqual({ role: "user", content: [{ type: "text", text: "weather?" }] });
    const assistant = chat.messages[2]!;
    expect(assistant.role).toBe("assistant");
    const callId = assistant.role === "assistant" ? assistant.tool_calls?.[0]?.id : undefined;
    expect(callId).toMatch(/^call_/);
    expect(chat.messages[3]).toEqual({ role: "tool", tool_call_id: callId, content: '{"temp":31}' });
    expect(chat.tools?.[0]?.function.name).toBe("get_weather");
    expect(chat.tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
    expect(chat.max_tokens).toBe(128);
    expect(chat.stop).toEqual(["END"]);
  });

  it("converts inline images to data URLs and estimates tokens", () => {
    const input = geminiSchema.parse({
      contents: [{ parts: [{ text: "describe" }, { inlineData: { mimeType: "image/png", data: "QUJD" } }] }],
    });
    const chat = geminiToChat(input, "m");
    expect(chat.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    });
    expect(estimateGeminiTokens(input)).toBeGreaterThan(0);
  });

  it("rejects candidateCount other than 1", () => {
    const input = geminiSchema.parse({ contents: [{ parts: [{ text: "hi" }] }], generationConfig: { candidateCount: 2 } });
    expect(() => geminiToChat(input, "m")).toThrow(/candidateCount/);
  });
});

describe("Gemini output rendering", () => {
  it("renders text and function calls in the non-streaming completion", () => {
    const out = geminiOutput.completion({
      id: "chatcmpl-1",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant", content: "checking",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Jakarta"}' } }],
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }, { model: "alias-1", messages: [{ role: "user", content: "hi" }] });
    expect(out).toMatchObject({
      modelVersion: "alias-1",
      responseId: "chatcmpl-1",
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      candidates: [{
        finishReason: "STOP",
        content: {
          role: "model",
          parts: [
            { text: "checking" },
            { functionCall: { name: "get_weather", args: { city: "Jakarta" } } },
          ],
        },
      }],
    });
  });

  it("accumulates fragmented tool arguments across streamed chunks", () => {
    const stream = geminiOutput.stream({ model: "alias-1", messages: [{ role: "user", content: "hi" }] });
    const first = stream.chunk({
      id: "chatcmpl-2",
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"ci' } }] } }],
    });
    expect(first).toBe("");
    stream.chunk({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Jakarta"}' } }] } }],
    });
    const last = stream.finish({ prompt_tokens: 3, completion_tokens: 4 });
    const payload = JSON.parse(last.replace(/^data: /, "").trim());
    expect(payload.candidates[0].content.parts).toEqual([
      { functionCall: { name: "get_weather", args: { city: "Jakarta" } } },
    ]);
    expect(payload.usageMetadata.totalTokenCount).toBe(7);
  });
});
