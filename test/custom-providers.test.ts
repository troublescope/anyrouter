import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTING_OBJECT } from "../src/account-cooldown";
import { decryptCredential, generateRouterKey, hashRouterKey, type EncryptedCredential } from "../src/credentials";

const origin = "https://router.test";
const basic = `Basic ${btoa("admin:test-admin-password")}`;
const apiKey = "synthetic-custom-key";
const openaiBase = "https://openai-gateway.example/v1";
const anthropicBase = "https://anthropic-gateway.example/llm";
const messages = [{ role: "user", content: "Hi" }];
const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }];
const openaiConfig = {
  type: "openai-compatible", name: "OpenAI gateway", base_url: openaiBase, apiKey,
  models: [{ id: "vendor/real-model", alias: "short", context_length: 16000, supports_tools: true, supports_vision: false }],
};
const anthropicConfig = {
  type: "anthropic-compatible", name: "Claude gateway", base_url: anthropicBase, apiKey,
  models: [{ id: "private-claude", alias: "claude", supports_tools: true }],
};
const upstream = vi.fn<typeof fetch>();
let token: string;

beforeAll(() => applyD1Migrations(env.DB, (env as Env & { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS));
beforeEach(async () => {
  upstream.mockReset().mockRejectedValue(new Error("Unexpected outbound fetch"));
  vi.stubGlobal("fetch", upstream);
  token = generateRouterKey();
  await env.DB.batch([
    ...["models", "provider_accounts", "router_keys"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("INSERT INTO router_keys (id, label, key_hash) VALUES (?, 'custom tests', ?)")
      .bind(crypto.randomUUID(), await hashRouterKey(token)),
  ]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function admin(path: string, method = "GET", body?: object, authorization = basic) {
  return exports.default.fetch(`${origin}/admin/api${path}`, {
    method, headers: { Origin: origin, Authorization: authorization, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

async function add(config: object) {
  const response = await admin("/accounts", "POST", config);
  expect(response.status).toBe(201);
  return (await response.json<{ id: string }>()).id;
}

function gateway(path: string, body?: object, extra: Record<string, string> = {}) {
  return exports.default.fetch(`${origin}/v1${path}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra },
    body: body && JSON.stringify(body),
  });
}

function chat(model: string, params: object = {}) {
  return gateway("/chat/completions", { model, messages, ...params });
}

function call(index: number) {
  const [url, init] = upstream.mock.calls[index]!;
  expect(init?.redirect).toBe("error");
  return { url, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined };
}

function completion(message: object = { role: "assistant", content: "ok" }, finish_reason = "stop") {
  return Response.json({ id: "chatcmpl_custom", object: "chat.completion", model: "real-model", created: 1,
    choices: [{ index: 0, message, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 2 }, gateway_extension: "preserved" });
}

function claudeCompletion(content: object[] = [{ type: "text", text: "ok" }], stop_reason = "end_turn") {
  return Response.json({ type: "message", model: "private-claude", id: "msg_custom", content, stop_reason,
    usage: { input_tokens: 4, output_tokens: 2 } });
}

function frame(type: string, data: object = {}) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
}
const claudeStart = frame("message_start", { message: { id: "msg_custom", type: "message", model: "private-claude",
  role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 0 } } });
const claudeStream = claudeStart + frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok 🦊" } }) + frame("content_block_stop", { index: 0 }) +
  frame("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + frame("message_stop");
const sse = (body: BodyInit) => new Response(body, { headers: { "Content-Type": "text/event-stream" } });

it("edits and clears per-account prefixes while preserving canonical IDs and key scope", async () => {
  const id = await add({ provider: "openai", label: "Main", apiKey, prefix: "Lab" });
  const path = `/accounts/${id}`;
  upstream.mockImplementation(async url => String(url).endsWith("/models")
    ? Response.json({ data: [{ id: "vendor/text", context_length: 8192 }] }) : completion());
  const ids = async () => (await (await gateway("/models")).json<{ data: {id:string}[] }>()).data.map(row => row.id);
  expect(await ids()).toContain("lab/vendor/text");
  expect(await (await admin(path)).json()).toMatchObject({ prefix: "lab" });
  expect((await admin(path, "PATCH", { prefix: "openrouter" })).status).toBe(400);
  expect((await admin(path, "PATCH", { prefix: "work" })).status).toBe(200);
  expect(await ids()).toContain("work/vendor/text");
  expect(await (await chat("work/vendor/text")).json()).toMatchObject({ model: "work/vendor/text" });
  expect(call(upstream.mock.calls.length - 1).body.model).toBe("vendor/text");
  const custom = await add(openaiConfig);
  expect((await admin(`/accounts/${custom}`, "PATCH", { prefix: "work" })).status).toBe(409);
  expect((await admin(`/accounts/${custom}`, "PATCH", { prefix: "team" })).status).toBe(200);
  expect(await ids()).toContain("team/short");
  await env.DB.prepare("UPDATE router_keys SET allowed_models = ?").bind(JSON.stringify(["openai/vendor/text"])).run();
  expect(await ids()).toEqual(["openai/vendor/text"]);
  expect((await chat("work/vendor/text")).status).toBe(404);
  expect((await chat("openai/vendor/text")).status).toBe(200);
  expect((await admin(path, "PATCH", { prefix: "" })).status).toBe(200);
  expect(await (await admin(path)).json()).not.toHaveProperty("prefix");
});

it("discovers Xingchi models and uses Responses for both JSON and streaming chat", async () => {
  await add({ provider: "xingchi", label: "Xingchi", apiKey });
  const model = "xingchi/gpt-6.1-sol";
  upstream.mockImplementationOnce(async () => Response.json({ data: [{ id: "gpt-6.1-sol" }] }))
    .mockImplementationOnce(async () => Response.json({ id: "resp_1", object: "response", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }))
    .mockImplementationOnce(async () => sse(frame("response.output_text.delta", { delta: "hello" }) + frame("response.completed", { response: {} })));
  expect(await (await gateway("/models")).json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ id: model })]) });
  expect(call(0).url).toBe("https://api.xingchiapi.com/v1/models");
  expect(await (await chat(model)).json()).toMatchObject({ model, choices: [{ message: { content: "ok" } }] });
  const stream = await (await chat(model, { stream: true })).text();
  expect(stream).toContain("hello");
  expect(stream).toContain("data: [DONE]");
  for (const i of [1, 2]) {
    const request = call(i);
    expect(request.url).toBe("https://api.xingchiapi.com/v1/responses");
    expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(request.headers.get("x-anyrouter-hop")).toBe("1");
    expect(request.body).toMatchObject({ model: "gpt-6.1-sol", input: expect.any(Array), store: false });
  }
});

it('retries a large Xingchi stream once and records the redacted failure and stripped fields', async () => {
  const id = await add({ provider: 'xingchi', prefix: 'xc', label: 'Xingchi-1', apiKey });
  const model = 'xc/gpt-6.3-astra';
  const params = { messages: [{role:'user', content:'x'.repeat(307828)}], stream:true, reasoning_effort:'high',
    temperature:0.2, tools, parallel_tool_calls:true, max_completion_tokens:2048, stream_options:{include_usage:true} };
  upstream.mockImplementationOnce(async () => Response.json({error:{message:`No available channel for model ${apiKey}`}}, {status:503}))
    .mockImplementationOnce(async () => sse(frame('response.output_text.delta', {delta:'ok'}) + frame('response.completed', {response:{}})));
  const result = await chat(model, params);
  expect(await result.text()).toContain('data: [DONE]');
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(call(0).body).toMatchObject({reasoning:{effort:'high'},temperature:0.2,parallel_tool_calls:true});
  expect(call(1).url).toBe('https://api.xingchiapi.com/v1/responses');
  expect(call(1).body).toEqual({model:'gpt-6.3-astra',stream:true,input:params.messages,store:false,max_output_tokens:2048,
    tools:[{type:'function',name:'lookup',parameters:{type:'object'}}]});
  await vi.waitFor(async () => {
    const raw = await env.DB.prepare('SELECT attempts FROM usage_logs WHERE request_id=?').bind(result.headers.get('x-request-id')).first<string>('attempts');
    expect(JSON.parse(raw ?? '[]')).toMatchObject([{accountId:id,status:503,upstreamError:'No available channel for model [REDACTED]'},
      {accountId:id,status:200,strippedParameters:['reasoning','temperature','parallel_tool_calls']}]);
  });
});

it('checks exact Responses probes through the terminal frame and redacts HTTP 200 failures', async () => {
  const id = await add({provider:'xingchi',label:'Xingchi-1',apiKey,prefix:'xc'});
  const probe = () => admin(`/accounts/${id}/test`, 'POST', {request:{model:'xc/astro',input:'Hi',stream:true}});
  const delta = frame('response.output_text.delta', {delta:'partial'});
  const error = {message:`no available channel ${apiKey}`};
  upstream.mockImplementationOnce(async () => Response.json({error}))
    .mockImplementationOnce(async () => sse(delta + frame('response.failed', {response:{error}})))
    .mockImplementationOnce(async () => sse(delta))
    .mockImplementationOnce(async () => sse(delta + frame('response.completed')));
  expect(await (await probe()).json()).toMatchObject({ok:false,status:503,details:{errors:Array(2).fill('HTTP 200: no available channel [REDACTED]')}});
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(call(0).body).toMatchObject({model:'astro',input:messages,stream:true});
  expect(await (await probe()).json()).toMatchObject({ok:false,status:502});
  expect(await (await probe()).json()).toMatchObject({ok:true,status:200});
});

it('switches Xingchi to chat on an explicit hint and persists only after a valid completion', async () => {
  const id = await add({provider:'xingchi',label:'Xingchi-1',apiKey});
  const path = `/accounts/${id}`;
  const hint = async () => new Response('Use /v1/chat/completions', {status:404});
  upstream.mockImplementationOnce(hint).mockImplementationOnce(async()=>Response.json({}))
    .mockImplementationOnce(hint).mockImplementation(async()=>completion());
  const model = 'xingchi/gpt-6.3-astra';
  expect((await chat(model)).status).toBe(502);
  expect(await (await admin(path)).json()).not.toHaveProperty('upstreamApiType');
  expect(await (await chat(model)).json()).toMatchObject({model,choices:[{message:{content:'ok'}}]});
  expect(call(2).url).toMatch(/\/responses$/);
  expect(await (await admin(path)).json()).toMatchObject({upstreamApiType:'chat_completions'});
  expect((await admin(path,'PATCH',{stripUnsupportedParameters:true})).status).toBe(200);
  const test = await admin(`${path}/test`, 'POST', {request:{model,messages,temperature:0.3,tools,max_tokens:8}});
  expect(await test.json()).toMatchObject({ok:true,details:{strippedParameters:['temperature']}});
  expect(call(4).url).toMatch(/\/chat\/completions$/);
  expect(call(4).body).toEqual({model:'gpt-6.3-astra',messages,tools,max_tokens:8});
});

it("discovers Jarvis models, forces Responses streaming and collects JSON completions", async () => {
  await add({ provider: "jarvis", label: "Jarvis AI", apiKey });
  const model = "jarvis/gpt-6.1-sol";
  const textStream = () => sse(
    frame("response.created", { response: { id: "resp_jarvis" } }) +
    frame("response.output_text.delta", { delta: "ok" }) +
    frame("response.completed", { response: { usage: { input_tokens: 3, output_tokens: 2 } } }));
  upstream.mockImplementationOnce(async () => Response.json({ data: [{ id: "gpt-6.1-sol" }] }))
    .mockImplementationOnce(async () => textStream())
    .mockImplementationOnce(async () => sse(
      frame("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "" } }) +
      frame("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 0, delta: '{"q":"x"}' }) +
      frame("response.completed", { response: { usage: { input_tokens: 4, output_tokens: 1 } } })))
    .mockImplementationOnce(async () => textStream());
  expect(await (await gateway("/models")).json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ id: model })]) });
  expect(call(0).url).toBe("https://jarvisai.to/v1/models");
  // Non-streaming clients get a collected JSON completion even though Jarvis requires stream=true upstream.
  expect(await (await chat(model, { max_tokens: 8 })).json()).toMatchObject({
    model, usage: { prompt_tokens: 3, completion_tokens: 2 },
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  });
  expect(await (await chat(model, { tools })).json()).toMatchObject({
    choices: [{ message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }] }, finish_reason: "tool_calls" }],
  });
  const stream = await (await chat(model, { stream: true })).text();
  expect(stream).toContain("ok");
  expect(stream).toContain("data: [DONE]");
  for (const i of [1, 2, 3]) {
    const request = call(i);
    expect(request.url).toBe("https://jarvisai.to/v1/responses");
    expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(request.headers.get("x-anyrouter-hop")).toBe("1");
    expect(request.body).toMatchObject({ model: "gpt-6.1-sol", stream: true, store: false });
  }
});

it("falls back when Jarvis pauses a model instead of rejecting the request", async () => {
  const jarvisId = await add({ provider: "jarvis", label: "Jarvis AI", apiKey });
  const paused = async () => Response.json({ error: { code: "invalid_request_error",
    message: "gpt-6.3-astra is paused for about two days; please switch to gpt-6.1-sol." } }, { status: 400 });
  upstream.mockImplementationOnce(paused).mockImplementationOnce(paused);
  const single = await chat("jarvis/gpt-6.3-astra", { stream: true });
  expect(single.status).toBe(502);
  expect(await single.json()).toMatchObject({ error: { code: "upstream_unavailable" } });

  const fallbackId = await add(openaiConfig);
  const created = await admin("/combos", "POST", { id: "jarvis-fallback", enabled: true,
    routes: [{ accountId: jarvisId, upstreamModel: "gpt-6.3-astra" }, { accountId: fallbackId, upstreamModel: "short" }] });
  expect(created.status).toBe(201);
  await created.text();
  upstream.mockImplementationOnce(paused).mockImplementationOnce(paused).mockImplementationOnce(async () => completion());
  const response = await chat("jarvis-fallback");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ model: "jarvis-fallback", choices: [{ message: { content: "ok" } }] });
  expect([0,1,2,3].map(i => call(i).url)).toEqual(Array(4).fill('https://jarvisai.to/v1/responses'));
  expect(call(4).url).toBe(`${openaiBase}/chat/completions`);
});

it.each([[400, "/v1/chat/completions is disabled upstream and /v1/responses (Responses API) must be used instead"],
  [404, "Use Responses API"]] as const)("recovers Sewaan HTTP %i once and persists for Messages", async (status, message) => {
  const id = await add({ ...openaiConfig, name: "Sewaan" });
  const model = "openai-compatible/short";
  upstream.mockImplementationOnce(async () => Response.json({ error: { message } }, { status }))
    .mockImplementationOnce(async () => Response.json({ id: "resp_1", object: "response", output: [
      { type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 3, output_tokens: 2 } }))
    .mockImplementationOnce(async () => sse(frame("response.output_text.delta", { delta: "hello" }) + frame("response.completed", { response: { usage: { input_tokens: 3, output_tokens: 1 } } })));
  expect(await (await chat(model)).json()).toMatchObject({ model, usage: { prompt_tokens: 3, completion_tokens: 2 } });
  expect(call(0).url).toBe(`${openaiBase}/chat/completions`);
  expect(call(1).url).toBe(`${openaiBase}/responses`);
  expect(call(1).body.input).toEqual(messages);
  const stream = await gateway("/messages", { model, messages, stream: true, max_tokens: 32 });
  expect(await stream.text()).toMatch(/hello[\s\S]*message_stop/);
  expect(call(2).url).toBe(`${openaiBase}/responses`);
  expect(call(2).body.max_output_tokens).toBe(32);
  expect(upstream).toHaveBeenCalledTimes(3);
  const health = await env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT).snapshot([[id, "vendor/real-model"]]);
  expect(health.targets[0]?.consecutive_failures ?? 0).toBe(0);
  expect(health.accounts).toEqual([]);
});

it("forwards low reasoning effort through native Responses to a ja-prefixed Jarvis model", async () => {
  await add({ provider: "jarvis", label: "Jarvis AI", apiKey, prefix: "ja" });
  upstream.mockImplementationOnce(async () => sse(
      frame("response.created", { response: { id: "resp_jarvis_low" } }) +
      frame("response.output_text.delta", { delta: "ok" }) +
      frame("response.completed", { response: { usage: { input_tokens: 3, output_tokens: 2 } } })));

  const response = await gateway("/responses", {
    model: "ja/gpt-6.3-astra",
    input: [{ role: "user", content: "Hi" }],
    reasoning: { effort: "low" },
    stream: true,
  });
  expect(call(0).body).toMatchObject({ model: "gpt-6.3-astra", reasoning: { effort: "low" }, stream: true });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("event: response.completed");
  expect(call(0).url).toBe("https://jarvisai.to/v1/responses");
});

it("detects a disabled endpoint during an admin probe and exposes the preference", async () => {
  const id = await add(openaiConfig);
  upstream.mockImplementationOnce(async () => new Response("Use the Responses API", { status: 404 }))
    .mockImplementationOnce(async () => Response.json({ id: "resp", object: "response", output: [] }));
  const probe = await admin(`/accounts/${id}/test`, "POST", {});
  expect(await probe.json()).toMatchObject({ ok: true, status: 200 });
  expect(call(1).url).toBe(`${openaiBase}/responses`);
  expect(await (await admin("/config")).json()).toMatchObject({ accounts: expect.arrayContaining([
    expect.objectContaining({ id, custom: expect.objectContaining({ upstreamApiType: "responses" }) }),
  ]) });
});

it('keeps the custom Responses preference until the suggested Chat endpoint works', async () => {
  const id = await add({...openaiConfig, upstreamApiType:'responses'});
  const path = `/accounts/${id}`;
  const hint = async () => new Response('Use /v1/chat/completions', {status:400});
  upstream.mockImplementationOnce(hint).mockImplementationOnce(async () => Response.json({}))
    .mockImplementationOnce(hint).mockImplementationOnce(async () => completion());
  const probe = () => admin(`${path}/test`, 'POST', {request:{model:'short',messages}});
  expect(await (await probe()).json()).toMatchObject({ok:false});
  expect(await (await admin(path)).json()).toMatchObject({upstreamApiType:'responses'});
  expect(await (await probe()).json()).toMatchObject({ok:true});
  expect(call(3).url).toBe(`${openaiBase}/chat/completions`);
  expect(call(3).body.model).toBe('vendor/real-model');
  expect(await (await admin(path)).json()).toMatchObject({upstreamApiType:'chat_completions'});
});

it("never replays an already translated Responses request", async () => {
  await add({ ...openaiConfig, upstreamApiType: "responses", base_url: "https://openai-gateway.example" });
  upstream.mockImplementationOnce(async () => new Response("use Responses API", { status: 400 }));
  expect((await chat("short")).status).toBe(400);
  expect(call(0).url).toBe(`${openaiBase}/responses`);
  expect(upstream).toHaveBeenCalledTimes(1);
});

async function combo(first: string, second: string) {
  const response = await admin("/combos", "POST", { id: "failover", enabled: true,
    routes: [{ accountId: first, upstreamModel: "claude" }, { accountId: second, upstreamModel: "short" }] });
  expect(response.status).toBe(201);
  await response.text();
}

function openaiStream() {
  const chunk = (delta: object, finish_reason: string | null, usage?: object) => `data: ${JSON.stringify({
    id: "chatcmpl_custom", object: "chat.completion.chunk", created: 1, model: "vendor/real-model",
    choices: usage ? [] : [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
  })}\n\n`;
  return sse(chunk({ role: "assistant", content: "ok" }, null) + chunk({}, "stop") +
    chunk({}, null, { prompt_tokens: 5, completion_tokens: 2 }) + "data: [DONE]\n\n");
}

describe("custom providers", () => {
  it("protects account CRUD and stores keys and extra header values encrypted", async () => {
    expect((await admin("/accounts", "POST", openaiConfig, "")).status).toBe(401);
    const id = await add({ ...openaiConfig, extra_headers: { "X-Gateway-Token": "mock-gateway-token" } });
    const path = `/accounts/${id}`;
    for (const method of ["GET", "PATCH", "DELETE"]) {
      expect((await admin(path, method, method === "PATCH" ? { enabled: false } : undefined, "")).status).toBe(401);
    }
    const account = await admin(path);
    const text = await account.text();
    expect(JSON.parse(text)).toMatchObject({ id, name: openaiConfig.name, type: openaiConfig.type, enabled: true,
      base_url: openaiBase, auth_style: "bearer", request_timeout_ms: 25000, models_source: "manual", has_extra_headers: true });
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain("mock-gateway-token");
    const stored = await env.DB.prepare("SELECT custom_config FROM provider_accounts WHERE id = ?").bind(id).first<string>("custom_config");
    expect(stored).not.toContain("mock-gateway-token");
    const credential = env.DB.prepare("SELECT iv, ciphertext FROM provider_credentials WHERE account_id = ?").bind(id);
    const encrypted = (await credential.first<EncryptedCredential>())!;
    expect(encrypted.ciphertext).not.toContain(apiKey);
    expect(await decryptCredential(env.ADMIN_CREDENTIALS_KEY, id, encrypted)).toBe(apiKey);
    expect((await admin(path, "PATCH", { name: "New name", apiKey: "replacement-key", enabled: false, extra_headers: {} })).status).toBe(200);
    const config = await (await admin("/config")).json<{ accounts: unknown[]; providers: string[]; discoveredModels: string[] }>();
    expect(config.providers).toContain("anthropic-compatible");
    expect(config.accounts).toMatchObject([{ id, label: "New name", enabled: false, credentialSource: "encrypted", custom: { has_extra_headers: false } }]);
    expect(config.discoveredModels).toEqual([]);
    expect(JSON.stringify(config)).not.toContain("replacement-key");
    expect((await credential.first<EncryptedCredential>())?.iv).not.toBe(encrypted.iv);
    expect((await admin(path, "DELETE")).status).toBe(204);
    expect(await credential.first()).toBeNull();
    expect((await admin(path)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("resolves OpenAI model aliases, lists capabilities, and passes through OpenAI JSON and tools", async () => {
    await add(openaiConfig);
    const model = "openai-compatible/short";
    const listing = await (await gateway("/models")).json<{ data: unknown[] }>();
    expect(listing.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "oa/short", object: "model", created: expect.any(Number), owned_by: "openai-compatible",
        context_length: 16000, capabilities: { tools: true, vision: false } }),
    ]));
    expect(upstream).not.toHaveBeenCalled(); // The saved catalog does not call the provider.
    upstream.mockImplementationOnce(async () => completion()).mockImplementationOnce(async () => completion({
      role: "assistant", content: null, tool_calls: [{ id: "call_custom", type: "function", function: { name: "lookup", arguments: "{}" } }],
    }, "tool_calls"));
    expect(await (await chat(model)).json()).toMatchObject({ model, gateway_extension: "preserved", choices: [{ message: { content: "ok" } }] });
    const result = await chat("short", { tools });
    expect(await result.json()).toMatchObject({ model: "short", choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "call_custom" }] } }] });
    expect(call(0).url).toBe(`${openaiBase}/chat/completions`);
    expect(call(0).headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
    expect(call(0).headers.get("x-api-key")).toBeNull();
    expect(call(1).body).toMatchObject({ model: "vendor/real-model", tools, messages });
  });

  it("resolves short IDs, preserves nested names on collision and respects existing key scopes", async () => {
    await add({ ...openaiConfig, prefix: "Lab", base_url: `${openaiBase}/chat/completions`,
      models: [{ id: "openrouter:deepsek" }, { id: "a/muse" }, { id: "b/muse" }] });
    await add({ ...anthropicConfig, base_url: `${anthropicBase}/v1/messages` });
    const ids = async () => (await (await gateway("/models")).json<{data: {id:string}[]}>()).data.map(item => item.id);
    expect(await ids()).toEqual(expect.arrayContaining(["lab/deepsek", "lab/a/muse", "lab/b/muse", "cl/claude"]));
    expect(await ids()).not.toContain("lab/muse");
    upstream.mockImplementationOnce(async () => completion()).mockImplementationOnce(async () => claudeCompletion());
    expect(await (await chat("lab/deepsek")).json()).toMatchObject({ model: "lab/deepsek" });
    expect(call(0).url).toBe(`${openaiBase}/chat/completions`);
    expect(call(0).body.model).toBe("openrouter:deepsek");
    expect((await chat("cl/claude")).status).toBe(200);
    expect(call(1).url).toBe(`${anthropicBase}/v1/messages`);
    await env.DB.prepare("UPDATE router_keys SET allowed_models = ?").bind(JSON.stringify(["openai-compatible/openrouter:deepsek"])).run();
    expect(await ids()).toEqual(["openai-compatible/openrouter:deepsek"]);
    expect((await chat("lab/deepsek")).status).toBe(404);
    upstream.mockImplementationOnce(async () => completion());
    expect((await chat("openai-compatible/openrouter:deepsek")).status).toBe(200);
  });

  it("detects a full Responses URL and rejects reserved prefixes and mismatched protocols", async () => {
    const id = await add({ ...openaiConfig, base_url: `${openaiBase}/responses/` });
    expect(await (await admin(`/accounts/${id}`)).json()).toMatchObject({ upstreamApiType: "responses", base_url: openaiBase });
    for (const prefix of ["openai", "cl", "auto", "a/b"]) {
      expect((await admin(`/accounts/${id}`, "PATCH", { prefix })).status).toBe(400);
    }
    expect((await admin(`/accounts/${id}`, "PATCH", { base_url: `${openaiBase}/messages` })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("omits both output token limits when the client supplies neither", async () => {
    await add(openaiConfig);
    upstream.mockImplementationOnce(async () => completion());
    const response = await chat("openai-compatible/short");
    expect(response.status).toBe(200);
    await response.text();
    expect(call(0).body).toEqual({ model: "vendor/real-model", messages });
  });

  it.each(["max_tokens", "max_completion_tokens"] as const)("clamps %s to the available context", async (field) => {
    await add({ ...openaiConfig, models: [{ id: "small", context_length: 300 }] });
    const prompt = [{ role: "user", content: "a".repeat(80) }];
    upstream.mockImplementationOnce(async () => completion());
    const response = await chat("openai-compatible/small", { messages: prompt, [field]: 1000 });
    expect(response.status).toBe(200);
    await response.text();
    expect(call(0).body).toEqual({ model: "small", messages: prompt, [field]: 24 }); // 300 - 20 - 256
  });

  it("skips a target with no room for even one output token", async () => {
    await add({ ...openaiConfig, models: [{ id: "small", context_length: 257 }] });
    const response = await chat("openai-compatible/small", { max_tokens: 16 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "no_capable_target" } });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("clamps Anthropic's required default and native Messages limits", async () => {
    await add({ ...anthropicConfig, models: [{ id: "private-claude", alias: "claude", context_length: 300 }] });
    upstream.mockImplementation(async () => claudeCompletion());
    const translated = await chat("anthropic-compatible/claude");
    const native = await gateway("/messages", { model: "claude", messages, max_tokens: 400 });
    expect(translated.status).toBe(200);
    expect(native.status).toBe(200);
    await translated.text();
    await native.text();
    expect(call(0).body.max_tokens).toBe(43);
    expect(call(1).body.max_tokens).toBe(43);
  });

  it.each([
    { error: { code: "context_length_exceeded", message: "request rejected" } },
    { error: { message: "max_tokens is too large for this model" } },
    "Prompt is too long for this model",
  ])("prefers a larger context after overflow and leaves the first target healthy (%j)", async (error) => {
    const id = await add({ ...openaiConfig, models: [
      { id: "small", context_length: 512 }, { id: "same-size", context_length: 512 }, { id: "large", context_length: 4096 },
    ] });
    const created = await admin("/combos", "POST", { id: "windows", enabled: true,
      routes: ["small", "same-size", "large"].map((upstreamModel) => ({ accountId: id, upstreamModel })) });
    expect(created.status).toBe(201);
    await created.text();
    upstream.mockImplementationOnce(async () => typeof error === "string" ? new Response(error, { status: 400 })
      : Response.json(error, { status: 400 })).mockImplementation(async () => completion());

    const response = await chat("windows", { max_tokens: 500 });
    expect(response.status).toBe(200);
    await response.text();
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(call(0).body).toMatchObject({ model: "small", max_tokens: 255 });
    expect(call(1).body).toMatchObject({ model: "large", max_tokens: 500 });

    const retry = await chat("openai-compatible/small", { max_tokens: 8 });
    expect(retry.status).toBe(200);
    await retry.text();
    expect(call(2).body.model).toBe("small");
    const health = await env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT).snapshot([[id, "small"]]);
    expect(health.accounts).toEqual([]);
    expect(health.targets[0]?.consecutive_failures ?? 0).toBe(0);
    expect(health.targets[0]?.open_until ?? 0).toBe(0);
  });

  it("reports exhausted context overflow separately from invalid client parameters", async () => {
    await add(openaiConfig);
    upstream.mockImplementationOnce(async () => Response.json({ error: { message: "Maximum context length is 8000 tokens" } }, { status: 400 }))
      .mockImplementationOnce(async () => Response.json({ error: { message: "Invalid temperature" } }, { status: 400 }));
    const overflow = await chat("openai-compatible/short");
    expect(overflow.status).toBe(502);
    expect(await overflow.json()).toMatchObject({ error: { code: "upstream_unavailable" } });
    const invalid = await chat("openai-compatible/short");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "provider_rejected_request" } });
  });

  it("streams OpenAI-format SSE and accounts for streaming usage", async () => {
    await add(openaiConfig);
    upstream.mockImplementation(async () => openaiStream());
    const model = "openai-compatible/short";
    const result = await gateway("/chat/completions", { model, messages, stream: true, stream_options: { include_usage: true } }, { "x-anyrouter-hop": "1" });
    expect(result.status).toBe(200);
    const text = await result.text();
    expect(text).toContain(`"model":"${model}"`);
    expect(text).toContain('"completion_tokens":2');
    expect(text).toContain("data: [DONE]");
    expect(call(0).headers.get("x-anyrouter-hop")).toBe("2");
    const rid = result.headers.get("X-Request-Id");
    await vi.waitFor(async () => expect(await env.DB.prepare("SELECT prompt_tokens, completion_tokens FROM usage_logs WHERE request_id = ?")
      .bind(rid).first()).toMatchObject({ prompt_tokens: 5, completion_tokens: 2 }));
  });

  it("translates Anthropic non-stream tool_use and tool_result in both directions", async () => {
    await add({ ...anthropicConfig, anthropic_version: "2024-01-01" });
    upstream.mockImplementationOnce(async () => claudeCompletion([{ type: "tool_use", id: "toolu_custom", name: "lookup", input: { x: "y" } }], "tool_use"))
      .mockImplementation(async () => claudeCompletion());
    const first = await chat("anthropic-compatible/claude", { tools });
    const { choices: [choice] } = await first.json<{ choices: { message: object; finish_reason: string }[] }>();
    expect(choice).toMatchObject({ finish_reason: "tool_calls", message: { tool_calls: [{ id: "toolu_custom", function: { arguments: '{"x":"y"}' } }] } });
    expect(call(0).url).toBe(`${anthropicBase}/v1/messages`);
    expect(call(0).headers.get("x-api-key")).toBe(apiKey);
    expect(call(0).headers.get("anthropic-version")).toBe("2024-01-01");
    expect(call(0).headers.get("Authorization")).toBeNull();
    expect(call(0).body).toMatchObject({ model: "private-claude", tools: [{ name: "lookup", input_schema: { type: "object" } }] });
    const next = await chat("claude", { tools, messages: [...messages, choice!.message, { role: "tool", tool_call_id: "toolu_custom", content: "done" }] });
    expect(await next.json()).toMatchObject({ choices: [{ message: { content: "ok" } }] });
    expect(call(1).body.messages.slice(-2)).toMatchObject([
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_custom", input: { x: "y" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_custom", content: [{ type: "text", text: "done" }] }] },
    ]);
    expect(await (await gateway("/messages", { messages, model: "claude", max_tokens: 8 })).json())
      .toMatchObject({ type: "message", model: "claude", content: [{ type: "text", text: "ok" }] });
  });

  it("preserves native Anthropic SSE bytes and usage, and translates SSE for OpenAI clients", async () => {
    await add(anthropicConfig);
    upstream.mockImplementation(async () => {
      const wire = frame("ping") + claudeStream;
      const bytes = new TextEncoder().encode(wire);
      const emojiOffset = wire.indexOf("🦊") + 1;
      return sse(new ReadableStream<Uint8Array>({ start(controller) {
        // Split a CRLF and a UTF-8 code point across network reads.
        controller.enqueue(bytes.slice(0, wire.indexOf("\r") + 1));
        controller.enqueue(bytes.slice(wire.indexOf("\r") + 1, emojiOffset));
        controller.enqueue(bytes.slice(emojiOffset));
        controller.close();
      } }));
    });
    const native = await gateway("/messages", { model: "claude", messages, max_tokens: 8, stream: true });
    expect(await native.text()).toBe(frame("ping") + claudeStream);
    expect(call(0).headers.get("anthropic-version")).toBe("2023-06-01");
    const rid = native.headers.get("X-Request-Id");
    await vi.waitFor(async () => expect(await env.DB.prepare("SELECT prompt_tokens, completion_tokens FROM usage_logs WHERE request_id = ?")
      .bind(rid).first()).toMatchObject({ prompt_tokens: 4, completion_tokens: 2 }));
    const translated = await chat("claude", { stream: true });
    const text = await translated.text();
    expect(text).toContain('"content":"ok 🦊"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain("event: message_start");
  });

  it("imports models and exposes the tiny probe body and sanitized error without credentials", async () => {
    const vendorKey = "Q7!";
    const gatewayToken = 'mock"edge"token';
    const authEcho = "dXBzdHJlYW0tb25seQ==";
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const extra_headers = { "User-Agent": "Custom/test", "x-edge-token": gatewayToken };
    const id = await add({ ...openaiConfig, apiKey: vendorKey, auth_style: "x-api-key", extra_headers });
    upstream.mockImplementationOnce(async () => Response.json({ data: [{ id: "new", context_length: 8192, supports_tools: false }, { id: vendorKey }] }))
      .mockImplementationOnce(async () => completion())
      .mockImplementation(async () => Response.json({ error: { message: `denied ${vendorKey} ${gatewayToken}\nAuthorization: Basic ${authEcho}` } }, { status: 401 }));
    const importBody = { accountId: id, type: openaiConfig.type, base_url: openaiBase };
    const imported = await admin("/accounts/fetch-models", "POST", importBody);
    expect(await imported.json()).toEqual({ models: [{ id: "new", context_length: 8192, supports_tools: false }] });
    expect(call(0).url).toBe(`${openaiBase}/models`);
    const path = `/accounts/${id}/test`;
    const success = await admin(path, "POST", {});
    const probeBody = { model: "vendor/real-model", messages: [{ role: "user", content: "hi" }], max_tokens: 16, stream: false };
    expect(await success.json()).toMatchObject({ ok: true, status: 200, latencyMs: expect.any(Number),
      details: { requestBodies: [JSON.stringify(call(1).body)] } });
    expect(call(1).body).toEqual(probeBody);
    const failed = await admin(path, "POST", {});
    const modelError = await admin("/accounts/fetch-models", "POST", importBody);
    const served = await chat("short");
    const output = await failed.text();
    expect(JSON.parse(output)).toMatchObject({ ok: false, status: 401, latencyMs: expect.any(Number),
      error: "HTTP 401: denied [REDACTED] [REDACTED] Authorization: [REDACTED]",
      details: { requestBodies: [JSON.stringify(call(2).body)] } });
    expect(modelError.status).toBe(502);
    expect(served.status).toBe(502);
    const diagnostic = `${output}\n${await modelError.text()}\n${await served.text()}\n${logs.mock.calls.flat().join("\n")}`;
    for (const secret of [vendorKey, gatewayToken, JSON.stringify(gatewayToken).slice(1, -1), authEcho]) expect(diagnostic).not.toContain(secret);
    for (let i = 0; i < upstream.mock.calls.length; i++) {
      const { headers } = call(i);
      expect(headers.get("x-api-key")).toBe(vendorKey);
      expect(headers.get("Authorization")).toBeNull();
      expect(headers.get("user-agent")).toBe("Custom/test");
      expect(headers.get("x-edge-token")).toBe(gatewayToken);
    }
  });

  it("retries the connection probe with max_completion_tokens when the provider requires it", async () => {
    const id = await add(openaiConfig);
    upstream.mockImplementationOnce(async () => Response.json({ error: { code: "unsupported_parameter", param: "max_tokens",
      message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }, { status: 400 }))
      .mockImplementationOnce(async () => completion());
    const response = await admin(`/accounts/${id}/test`, "POST", {});
    expect(upstream).toHaveBeenCalledTimes(2);
    const prompt = { model: "vendor/real-model", messages: [{ role: "user", content: "hi" }], stream: false };
    expect(call(0).body).toEqual({ ...prompt, max_tokens: 16 });
    expect(call(1).body).toEqual({ ...prompt, max_completion_tokens: 16 });
    expect(await response.json()).toMatchObject({ ok: true, status: 200, details: {
      requestBodies: [JSON.stringify(call(0).body), JSON.stringify(call(1).body)],
    } });
  });

  it("captures Anthropic's actual probe JSON and redacts credentials echoed in it", async () => {
    const id = await add({ ...anthropicConfig, models: [{ id: `private-${apiKey}` }] });
    upstream.mockImplementationOnce(async () => claudeCompletion());
    const response = await admin(`/accounts/${id}/test`, "POST", {});
    const body = call(0).body;
    expect(body).toEqual({ model: `private-${apiKey}`, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      stream: false, max_tokens: 16 });
    expect(await response.json()).toMatchObject({ ok: true, details: {
      requestBodies: [JSON.stringify({ ...body, model: "private-[REDACTED]" })],
    } });
  });

  it("validates URLs and reserved headers without fetching on create, edit, or model import", async () => {
    for (const base_url of ["http://upstream.example", "https://localhost..", "https://host.LOCAL.", "https://127.0.0.2", "https://10.1.2.3",
      "https://172.31.0.1", "https://192.168.1.1", "https://169.254.169.254", "https://[::1]", "https://[fc00::1]", "https://[fd12::1]",
      "https://[::ffff:127.0.0.1]", "https://2130706433", "https://0x7f000001", "https://0177.0.0.1", "https://134744072",
      "https://router.test.:443/v1", "https://user:pass@upstream.example", "https://upstream.example/v1?api_key=secret"]) {
      const response = await admin("/accounts", "POST", { ...openaiConfig, base_url });
      expect(response.status, base_url).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_base_url", param: "base_url" } });
    }
    const id = await add(openaiConfig);
    expect((await admin(`/accounts/${id}`, "PATCH", { base_url: "https://10.0.0.1" })).status).toBe(400);
    expect((await admin("/accounts/fetch-models", "POST", { type: openaiConfig.type, base_url: "https://127.0.0.1", apiKey })).status).toBe(400);
    expect((await admin(`/accounts/${id}`, "PATCH", { extra_headers: { aUtHoRiZaTiOn: "Basic mock" } })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([["https://192.168.0.2/v1", 502], ["https://0x7f000001/v1", 502], [origin + "/v1", 508]] as const)(
    "blocks a stored unsafe URL at request time: %s", async (url, status) => {
      const id = await add(openaiConfig);
      await env.DB.prepare("UPDATE provider_accounts SET custom_config = json_set(custom_config, '$.base_url', ?) WHERE id = ?").bind(url, id).run();
      const result = await chat("openai-compatible/short");
      expect(result.status).toBe(status);
      const probe = await admin(`/accounts/${id}/test`, "POST", {});
      expect(await probe.json()).toMatchObject({ ok: false, status });
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it("uses the configured start timeout before falling back", async () => {
    const first = await add({ ...anthropicConfig, request_timeout_ms: 10 });
    const second = await add(openaiConfig);
    await combo(first, second);
    upstream.mockImplementationOnce(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    })).mockImplementation(async () => completion());
    const response = await chat("failover");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: "failover", choices: [{ message: { content: "ok" } }] });
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([`${anthropicBase}/v1/messages`, `${openaiBase}/chat/completions`]);
  });

  it.each([false, true])("does not expose upstream SSE errors (first frame committed: %s)", async (started) => {
    const first = await add(anthropicConfig);
    const second = await add(openaiConfig);
    await combo(first, second);
    upstream.mockImplementation(async url => url === `${anthropicBase}/v1/messages` ? sse((started ? claudeStart : frame("ping")) +
      frame("error", { error: { type: "overloaded_error", message: `do not expose ${apiKey}` } })) : openaiStream());
    const result = await gateway("/messages", { model: "failover", max_tokens: 8, messages, stream: true });
    const text = await result.text();
    expect(result.status).toBe(200);
    expect(text).not.toContain(apiKey);
    expect(text).toContain(started ? "upstream stream ended early" : "event: message_stop");
    expect(upstream).toHaveBeenCalledTimes(started ? 1 : 3);
  });
});
