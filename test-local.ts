/**
 * Scenario runner for the local (no-wrangler) harness. Run via esbuild bundle:
 *
 *   ./node_modules/.bin/esbuild test-local.ts --bundle --platform=node \
 *     --format=esm --alias:cloudflare:workers=./cloudflare-stub.ts \
 *     --alias:cloudflare:sockets=./cloudflare-sockets-stub.ts \
 *     --outfile=./.local-test.mjs && node ./.local-test.mjs
 * (/tmp is not writable on Termux; delete .local-test.mjs afterwards.)
 *
 * Scenarios cover auth, routing, JSON/SSE translation, usage, fallback,
 * validation, admin auth/reset, and client cancellation.
 */
import {
  createLocalContext,
  type LocalD1,
  TEST_TOKEN,
  OPENAI_ACCOUNT,
  ANTHROPIC_ACCOUNT,
  TEST_ADMIN_PASSWORD,
} from "./local";
import { installMockFetch, mockProvider, pausedOpenaiStream } from "./mock-provider";
import { readdirSync } from "node:fs";
import { createParser } from "eventsource-parser";
import { enqueueUsageLog } from "./src/usage";
import { largeSlotInFlight, resetLargeSlotsForTests } from "./src/large-request";
import { invalidateProviderCredentialCaches, readProviderKeys } from "./src/storage";
import { usageCounters } from "./src/usage";
import { ROUTING_OBJECT, type RoutingKey } from "./src/account-cooldown";
import type { AdminConfig, ComboStrategy } from "./src/admin/contracts";
import { invalidateRoutingHealth } from "./src/routing-health";
import { encryptCredential } from "./src/credentials";
import { redact } from "./src/redact";
import { exchangeAntigravityCode, resolveAntigravityClientSecret } from "./src/antigravity-oauth";
import { DEFAULT_TOKEN_SAVER_SETTINGS } from "./src/token-saver";
import { brokenToolJson, cleanedToolOutput, codingTranscript, encodedToolOutput, noisyToolOutput,
  prettyToolJson, toolList, toolRound, toolStack } from "./test/token-saver-fixtures";

// Capture Worker logs so the secrecy scenario can assert on them.
const realLog = console.log;
const captured: string[] = [];
console.error = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };

installMockFetch();
const ctx = createLocalContext();
await ctx.seed();
ctx.sqlite.exec('UPDATE pricing_sync SET next_sync=unixepoch()+86400');

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}`, "Content-Type": "application/json" };
const basic = `Basic ${btoa(`admin:${TEST_ADMIN_PASSWORD}`)}`;
const openaiKey = [OPENAI_ACCOUNT, "upstream-openai"] as const;
const anthropicKey = [ANTHROPIC_ACCOUNT, "upstream-claude"] as const;
const coordinator = () => ctx.cooldowns.getByName(ROUTING_OBJECT);
const targetHealth = (key: RoutingKey = openaiKey) => coordinator().snapshot([key]).targets[0];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function usageRows(): any[] {
  return ctx.sqlite
    .prepare("SELECT * FROM usage_logs ORDER BY rowid")
    .all()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((r: any) => ({ ...r }));
}

function resetScenario(): void {
  resetLargeSlotsForTests();
  delete ctx.env.LARGE_REQ_SLOTS;
  mockProvider.reset("normal");
  ctx.sqlite.exec("DELETE FROM usage_logs");
  ctx.cooldowns.clear();
  invalidateRoutingHealth(ctx.env);
  ctx.kv.clear();
  captured.length = 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function chat(model: string, params: object = {}, extra: any = {}): Promise<Response> {
  return ctx.fetch("/v1/chat/completions", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }], ...params }),
    ...extra,
  });
}

function postProtocol(path: string, body: object, headers: HeadersInit = authHeaders) {
  return ctx.fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

type ToolDelta = { index: number; id?: string; function: { name?: string; arguments: string } };
type SseChunk = {
  choices?: { delta: { content?: string; reasoning_content?: string; tool_calls?: ToolDelta[] }; finish_reason: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
  error?: { message: string; type: string; code: string };
};

function packets(text: string): (SseChunk | "[DONE]")[] {
  return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => {
    const data = line.slice(6);
    return data === "[DONE]" ? data : JSON.parse(data);
  });
}

function namedPackets(text: string) {
  // Wire tests check the emitted event name as well as its JSON discriminator.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const packets: any[] = [];
  createParser({ onEvent: ({ event, data }) => {
    const payload = JSON.parse(data);
    assert(event === payload.type, `SSE event ${event} disagrees with JSON type ${payload.type}`);
    packets.push(payload);
  } }).feed(text);
  return packets;
}

function assertIncomplete(text: string) {
  const frames = packets(text);
  assert(!frames.includes("[DONE]"), "incomplete stream must not emit [DONE]");
  const errors = frames.filter((frame) => frame !== "[DONE]" && frame.error);
  assert(errors.length === 1 && errors[0] === frames.at(-1), `expected one final SSE error: ${text}`);
  assert(JSON.stringify(errors[0]) === JSON.stringify({ error: {
    message: "upstream stream ended early", type: "stream_incomplete", code: "stream_incomplete",
  } }), "expected the exact sanitized stream error");
}

const agentResponses = "agentrouter/gpt-local-stream";
const agentChat = "agentrouter/chat-local-stream";
const gemini = "antigravity/gemini-local-stream";
const streamModels = ["openai-only", "claude-only", agentResponses, agentChat, gemini];

async function withStreamingAccounts(run: () => Promise<void>) {
  const saved = ctx.env.PROVIDER_API_KEYS;
  ctx.sqlite.exec(`INSERT INTO provider_accounts (id, label, provider, secret_ref) VALUES
    ('stream-agentrouter', 'AgentRouter stream', 'agentrouter', 'test-agent-stream'),
    ('stream-antigravity', 'Antigravity stream', 'antigravity', 'test-gemini-stream')`);
  try {
    ctx.env.PROVIDER_API_KEYS = JSON.stringify({ ...JSON.parse(saved),
      "test-agent-stream": "fake-agent-stream", "test-gemini-stream": "fake-gemini-stream",
    });
    await run();
  } finally {
    ctx.sqlite.exec("DELETE FROM provider_accounts WHERE id IN ('stream-agentrouter', 'stream-antigravity')");
    ctx.env.PROVIDER_API_KEYS = saved;
  }
}

async function within<T>(promise: Promise<T>, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), 2_000);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

async function accepted(model = "combo", params: object = {}) {
  const before = mockProvider.calls.length;
  const response = await chat(model, params);
  const body = await response.text();
  await ctx.flush();
  assert(response.status === 200, `${model}: expected 200, got ${response.status}: ${body}`);
  return mockProvider.calls.slice(before).map(({ provider }) => provider).join(",");
}

async function withClock(run: (advance: (ms: number) => void) => Promise<void>) {
  const now = Date.now;
  let time = now();
  Date.now = () => time;
  try { await run((ms) => { time += ms; }); }
  finally { Date.now = now; }
}

async function withStrategy(strategy: ComboStrategy, run: () => Promise<void>) {
  const update = ctx.sqlite.prepare("UPDATE models SET strategy = ? WHERE id = 'combo'");
  update.run(strategy);
  try { await run(); }
  finally { update.run("priority"); }
}

const results: { name: string; ok: boolean; detail?: string }[] = [];
async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  resetScenario();
  try {
    await fn();
    await ctx.flush();
    results.push({ name, ok: true });
    realLog(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error) });
    realLog(`FAIL  ${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  } finally {
    await ctx.flush();
  }
}

if (process.env.DO_LOAD) for (const [concurrency,delay] of [[1,0],[20,0],[20,100]] as const) {
  await scenario(`DO load: 1000 requests at concurrency ${concurrency}, stream hold ${delay}ms`, async () => {
    const counts: Record<string,number> = {};
    const get = ctx.cooldowns.getByName;
    ctx.cooldowns.getByName = function(name) {
      return new Proxy(get.call(this,name), {get(object,method) {
        return (...args:unknown[]) => {
          const key=String(method);
          counts[key]=(counts[key] ?? 0)+1;
          return Reflect.apply(Reflect.get(object,method),object,args);
        };
      }});
    };
    ctx.env.RATE_LIMIT_RPM='5000';
    try {
      for (let i=0;i<1000;i+=concurrency) {
        await Promise.all(Array.from({length:concurrency},async(_,j)=>{
          const stream=(i+j)%2===0;
          const response=await chat('openai-only',{stream});
          if (delay && stream) await new Promise(resolve=>setTimeout(resolve,delay));
          const body=await response.text();
          assert(response.ok && (!stream || body.includes('[DONE]')), 'load request failed');
        }));
      }
      await ctx.flush();
      assert(usageRows().length===1000,'lost usage rows');
      realLog('DO RPC calls',concurrency,delay,counts,Object.values(counts).reduce((a,b)=>a+b,0));
    } finally {
      ctx.cooldowns.getByName=get;
      delete ctx.env.RATE_LIMIT_RPM;
    }
  });
}

await scenario("auth: either router-key header works; invalid or conflicting keys return 401", async () => {
  const wrong = `ar_${"02".repeat(32)}`;
  for (const headers of [
    {}, { Authorization: `Bearer ${wrong}` }, { "x-api-key": wrong },
    { Authorization: `Bearer ${TEST_TOKEN}`, "x-api-key": wrong },
    { Authorization: `Bearer ${wrong}`, "x-api-key": TEST_TOKEN },
    { Authorization: "Basic invalid", "x-api-key": TEST_TOKEN },
    { Authorization: `Bearer ${TEST_TOKEN}`, "x-api-key": "" },
  ]) {
    const res = await ctx.fetch("/v1/models", { headers });
    assert(res.status === 401 && (await res.json()).error.code === "invalid_api_key", "expected 401 invalid_api_key");
  }
  assert(mockProvider.calls.length === 0, "invalid keys must not reach providers");

  for (const headers of [authHeaders, { "x-api-key": TEST_TOKEN }, { ...authHeaders, "x-api-key": TEST_TOKEN }]) {
    const res = await ctx.fetch("/v1/models", { headers });
    assert(res.status === 200, `expected authenticated 200, got ${res.status}`);
    const { data } = await res.json();
    assert(data.some((model: { id: string }) => model.id === "combo"), "expected combo alias");
  }
});

await scenario("CORS: unauthenticated preflight, configured origins, SSE and errors; no admin CORS", async () => {
  const origin = "https://chat.example";
  const requested = ["authorization", "x-api-key", "content-type", "anthropic-version", "anthropic-beta"];
  const headers = { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": requested.join(",") };
  const preflight = (origin: string) => ctx.fetch("/v1/chat/completions", { method: "OPTIONS", headers: { ...headers, Origin: origin } });
  const open = await preflight(origin);
  assert(open.status === 204 && await open.text() === "", `expected empty preflight 204, got ${open.status}`);
  assert(open.headers.get("Access-Control-Allow-Origin") === "*", "expected default wildcard on /v1");
  assert(open.headers.get("Access-Control-Allow-Methods")?.split(/\s*,\s*/).includes("POST"), "expected POST to be allowed");
  const allowed = open.headers.get("Access-Control-Allow-Headers")?.toLowerCase().split(/\s*,\s*/);
  assert(requested.every((name) => allowed?.includes(name)), "missing required CORS headers");
  assert(Number(open.headers.get("Access-Control-Max-Age")) > 0, "expected preflight max-age");
  assert(ctx.kv.size === 0 && mockProvider.calls.length === 0, "preflight must not rate-limit or call upstream");

  ctx.env.CORS_ALLOWED_ORIGINS = `https://other.example, ${origin}`;
  try {
    const approved = await preflight(origin);
    assert(approved.status === 204 && approved.headers.get("Access-Control-Allow-Origin") === origin, "allowlisted preflight should reflect its origin");
    const denied = await preflight("https://denied.example");
    assert(!denied.headers.has("Access-Control-Allow-Origin"), "unlisted origin must not be allowed");
    const ok = await chat("openai-only", {}, { headers: { ...authHeaders, Origin: origin } });
    assert(ok.status === 200 && ok.headers.get("Access-Control-Allow-Origin") === origin, "missing JSON response CORS");
    assert(ok.headers.get("Vary")?.split(/\s*,\s*/).includes("Origin"), "configured CORS must vary on Origin");
    const sse = await chat("openai-only", { stream: true }, { headers: { ...authHeaders, Origin: origin } });
    assert(sse.status === 200 && sse.headers.get("Access-Control-Allow-Origin") === origin, "missing SSE response CORS");
    assert((await sse.text()).trimEnd().endsWith("data: [DONE]"), "CORS must not alter the stream");
    const unauthorized = await ctx.fetch("/v1/models", { headers: { Origin: origin } });
    assert(unauthorized.status === 401 && unauthorized.headers.get("Access-Control-Allow-Origin") === origin, "missing auth-error CORS");
  } finally {
    delete ctx.env.CORS_ALLOWED_ORIGINS;
  }
  const admin = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic, Origin: origin } });
  assert(admin.status === 200 && !admin.headers.has("Access-Control-Allow-Origin"), "admin must not get wildcard CORS");
});

await scenario("normal: non-stream chat rewrites model, uses server credential, logs usage", async () => {
  const res = await chat("openai-only");
  assert(res.status === 200, `expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.model === "openai-only", `model should be rewritten, got ${body.model}`);
  assert(body.choices[0].message.content === "mock hello", "expected mock content");
  assert(mockProvider.calls.length === 1, `expected 1 upstream call, got ${mockProvider.calls.length}`);
  const call = mockProvider.calls[0]!;
  assert(call.url === "https://api.openai.com/v1/chat/completions", `unexpected url ${call.url}`);
  assert(call.headers.authorization === "Bearer fake-openai-secret", "expected server-side credential");
  assert(call.body.model === "upstream-openai", "expected upstream model rewrite");
  await ctx.flush();
  const rows = usageRows();
  assert(rows.length === 1 && rows[0].prompt_tokens === 11 && rows[0].completion_tokens === 7,
    `expected usage row 11/7, got ${JSON.stringify(rows)}`);
});

await scenario('costs: deferred streaming charges survive removal of manual rates', async () => {
  const headers = { Authorization: basic, Origin: 'https://local.test', 'Content-Type': 'application/json' };
  const rate = { model_id: 'OpenAI/Upstream-Openai', input_per_m: 2, output_per_m: 5 };
  const saved = await ctx.fetch('/admin/api/pricing', { method:'PUT', headers, body:JSON.stringify(rate) });
  assert(saved.status === 204, 'manual price was not saved');
  await (await chat('openai-only', { stream:true })).text();
  await ctx.flush();
  const removed = await ctx.fetch('/admin/api/pricing?model_id=upstream-openai', { method:'DELETE', headers });
  assert(removed.status === 204, 'manual price was not removed');
  const stats = await (await ctx.fetch('/admin/api/costs?model=upstream-openai', { headers })).json();
  assert(stats.today === 57e-6 && stats.recent[0].estimated === 0, 'expected 11 input and 7 output tokens at the saved rates');
});

await scenario("sse: OpenAI streaming passes through and records streamed usage", async () => {
  const res = await chat("openai-only", { stream: true });
  assert(res.status === 200, `expected 200, got ${res.status}`);
  const text = await res.text();
  assert(text.includes('"content":"mock "') && text.includes("mock hello") === false, "expected chunked content");
  assert(text.trimEnd().endsWith("data: [DONE]"), "expected [DONE] terminator");
  await ctx.flush();
  const rows = usageRows();
  assert(rows[0].streamed === 1 && rows[0].prompt_tokens === 11, `expected streamed usage, got ${JSON.stringify(rows[0])}`);
});

await scenario("sse: records usage for all adapters; only explicit true receives the final usage chunk", () => withStreamingAccounts(async () => {
  for (const model of streamModels) {
    for (const includeUsage of [true, false, undefined]) {
      // OpenAI finish_reason is sufficient even without an upstream [DONE].
      mockProvider.reset(model === "openai-only" ? "terminal-eof" : "normal");
      const res = await chat(model, { stream: true,
        ...(includeUsage === undefined ? {} : { stream_options: { include_usage: includeUsage } }),
      });
      assert(res.status === 200, `${model}: expected SSE 200, got ${res.status}`);
      const frames = packets(await res.text());
      assert(frames.at(-1) === "[DONE]" && frames.filter((frame) => frame === "[DONE]").length === 1, `${model}: expected one [DONE]`);
      const chunks = frames.filter((frame) => frame !== "[DONE]");
      assert(chunks.some((chunk) => chunk.choices?.[0]?.finish_reason === "stop"), `${model}: missing finish chunk`);
      assert(chunks.every((chunk) => !Object.hasOwn(chunk.choices?.[0]?.delta ?? {}, "reasoning_content")), `${model}: must not invent reasoning`);
      if (includeUsage) {
        const reported = chunks.at(-1);
        assert(reported?.choices?.length === 0 && reported.usage?.total_tokens === 18, `${model}: missing final usage`);
        assert(chunks.slice(0, -1).every((chunk) => chunk.usage === null), `${model}: usage must only appear at the end`);
      } else {
        assert(chunks.every((chunk) => !Object.hasOwn(chunk, "usage")), `${model}: unsolicited usage in stream`);
      }
      assert(mockProvider.calls.length === 1, `${model}: expected one upstream call`);
      const call = mockProvider.calls[0]!;
      if (call.url.endsWith("/chat/completions")) {
        assert(call.body.stream_options?.include_usage === true, `${model}: upstream usage must be requested regardless of client opt-in`);
      } else {
        assert(!Object.hasOwn(call.body, "stream_options"), `${model}: native usage should not require a Chat Completions flag`);
      }
      await ctx.flush();
      const row = usageRows().at(-1);
      assert(row?.http_status === 200 && row?.error_code === null && row?.prompt_tokens === 11 && row?.completion_tokens === 7,
        `${model}: expected final internal usage 11/7, got ${JSON.stringify(row)}`);
    }
  }
}));

await scenario("sse: only an explicit chat [DONE] can recover missing finish_reason", () => withStreamingAccounts(async () => {
  for (const model of streamModels) {
    for (const mode of ["unfinished-eof", "unfinished-done"] as const) {
      mockProvider.reset(mode);
      const res = await chat(model, { stream: true, stream_options: { include_usage: true } });
      assert(res.status === 200, `${model}: expected committed SSE`);
      const text = await res.text();
      const first = packets(text)[0];
      assert(first !== "[DONE]" && first?.choices?.length === 1, `${model}: expected partial output before the error`);
      if (mode === 'unfinished-done' && (model === 'openai-only' || model === agentChat)) {
        await ctx.flush();
        assert(packets(text).at(-1) === '[DONE]' && usageRows().at(-1).http_status === 200, 'chat completion must be repaired');
        continue;
      }
      assertIncomplete(text);
      assert(mockProvider.calls.length === 1, `${model}: committed output must not fall back`);
      await ctx.flush();
      const row = usageRows().at(-1);
      assert(row?.http_status === 502 && row?.error_code === "stream_incomplete", `${model}: usage must record a failure`);
      if (model !== agentResponses) {
        assert(row?.prompt_tokens === 11 && row?.completion_tokens === 7, `${model}: usage sent before failure must still be captured`);
      }
    }
  }
}));

await scenario("sse: a bare [DONE] allows fallback only before any mapped output", async () => {
  mockProvider.setMode("bare-done");
  const single = await chat("openai-only", { stream: true });
  assert(single.headers.get("Content-Type")?.startsWith("text/event-stream"), "exhausted early stream should return an SSE error");
  assertIncomplete(await single.text());
  await ctx.flush();
  assert(usageRows().at(-1)?.http_status === 502, "empty incomplete stream must be logged as a failure");

  mockProvider.reset();
  let attempts = 0;
  mockProvider.plan = () => ++attempts === 1 ? "bare-done" : "normal";
  const fallback = await chat("combo", { stream: true });
  const frames = packets(await fallback.text());
  assert(attempts === 2 && frames.at(-1) === "[DONE]", "uncommitted failure must fall back");
  assert(frames.every((frame) => frame === "[DONE]" || !frame.error), "failed attempt must not leak to a successful fallback");
});

await scenario("sse: translated parallel calls keep their global indexes, IDs, and arguments", () => withStreamingAccounts(async () => {
  for (const model of ["claude-only", agentResponses, gemini]) {
    mockProvider.reset("toolcalls");
    const res = await chat(model, { stream: true });
    const frames = packets(await res.text());
    const chunks = frames.filter((frame) => frame !== "[DONE]");
    assert(frames.at(-1) === "[DONE]" && chunks.at(-1)?.choices?.[0]?.finish_reason === "tool_calls", `${model}: missing tool finish`);
    assert(chunks.slice(0, -1).every((chunk) => chunk.choices?.[0]?.finish_reason === null), `${model}: tool deltas must not finish the stream`);
    const tools = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta.tool_calls ?? []);
    const expected = model === gemini ? "0,1,2,0,2,1,3,4" : "0,1,0,1,0,1";
    assert(tools.map((tool) => tool.index).join(",") === expected, `${model}: indexes changed between fragments`);
    const ids = tools.flatMap((tool) => tool.id ? [tool.id] : []);
    const count = model === gemini ? 5 : 2;
    assert(ids.length === count && new Set(ids).size === count, `${model}: tool IDs must be emitted once and be distinct`);
    for (const [index, value] of (model === gemini ? ["a", "b", "c"] : ["a", "b"]).entries()) {
      const args = tools.filter((tool) => tool.index === index).map((tool) => tool.function.arguments).join("");
      assert(JSON.parse(args).value === value, `${model}: arguments crossed between parallel tools`);
    }
  }
}));

await scenario("reasoning: Anthropic and AgentRouter expose only public reasoning in JSON and SSE", () => withStreamingAccounts(async () => {
  for (const model of ["claude-only", agentResponses, agentChat]) {
    mockProvider.reset("thinking");
    const res = await chat(model);
    const json = await res.text();
    const message = JSON.parse(json).choices[0].message;
    assert(message.reasoning_content === "Check the example." && message.content === "mock hello", `${model}: wrong JSON reasoning`);
    assert(!json.includes("private-") && !Object.hasOwn(message, "reasoning"), `${model}: exposed raw reasoning metadata`);

    const streamed = await chat(model, { stream: true });
    const text = await streamed.text();
    const frames = packets(text);
    const deltas = frames.flatMap((frame) => frame === "[DONE]" ? [] : frame.choices?.map((choice) => choice.delta) ?? []);
    assert(deltas.map((delta) => delta.reasoning_content ?? "").join("") === "Check the example.", `${model}: missing streamed reasoning`);
    assert(deltas.map((delta) => delta.content ?? "").join("") === "mock hello", `${model}: reasoning must not mix with answer text`);
    assert(!text.includes("private-") && !text.includes('"reasoning":') && frames.at(-1) === "[DONE]", `${model}: leaked reasoning metadata or missed terminal`);
  }
}));

await scenario("sse: keep-alives repeat only after the first chunk and stop on close, error, or abort", async () => {
  const interval = 25;
  ctx.env.SSE_KEEP_ALIVE_MS = String(interval);
  try {
    for (const end of ["complete", "error", "abort"] as const) {
      const failuresBefore = targetHealth()?.consecutive_failures ?? 0;
      mockProvider.reset();
      const ready = Promise.withResolvers<ReturnType<typeof pausedOpenaiStream>>();
      mockProvider.plan = (call) => {
        const fixture = pausedOpenaiStream(call);
        ready.resolve(fixture);
        return fixture.response;
      };
      const aborter = new AbortController();
      let returned = false;
      const pending = chat("openai-only", { stream: true }, { signal: aborter.signal });
      void pending.then(() => { returned = true; }, () => undefined);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const fixture = await within(ready.promise, "mock upstream start");
        await new Promise((resolve) => setTimeout(resolve, interval * 3));
        assert(!returned, "response must not be committed by a pre-first-chunk keep-alive");
        fixture.sendFirst();
        const res = await within(pending, "first data chunk");
        reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const first = await within(reader.read(), "first mapped chunk");
        assert(decoder.decode(first.value).startsWith("data: "), "first bytes must be a mapped data chunk");
        for (let i = 0; i < 2; i++) {
          const heartbeat = await within(reader.read(), "idle keep-alive");
          assert(decoder.decode(heartbeat.value) === ": keep-alive\n\n", "expected an SSE comment during the idle gap");
        }
        if (end === "complete") fixture.finish();
        if (end === "error") fixture.drop();
        if (end === "abort") aborter.abort();
        let tail = "";
        for (;;) {
          const { done, value } = await within(reader.read(), "stream teardown");
          if (done) break;
          tail += decoder.decode(value);
        }
        if (end === "complete") assert(packets(tail).at(-1) === "[DONE]", "keep-alive must not disrupt completion");
        if (end === "error") assertIncomplete(tail);
        if (end === "abort") {
          assert(tail === "", "cancellation must not send an extra frame");
          await within(fixture.cancelled, "upstream cancellation");
          await ctx.flush();
          assert((targetHealth()?.consecutive_failures ?? 0) === failuresBefore, "client abort must not count as an upstream failure");
        }
      } finally {
        aborter.abort();
        await reader?.cancel();
      }
    }
  } finally {
    delete ctx.env.SSE_KEEP_ALIVE_MS;
  }
});

await scenario("translator: Anthropic tool_use → OpenAI tool_calls round-trip", async () => {
  mockProvider.setMode("toolcalls");
  const res = await chat("claude-only", {
    tools: [{
      type: "function",
      function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
    }],
    tool_choice: "required",
  });
  assert(res.status === 200, `expected 200, got ${res.status}`);
  const choice = (await res.json()).choices[0];
  assert(choice.finish_reason === "tool_calls", `expected tool_calls, got ${choice.finish_reason}`);
  assert(choice.message.tool_calls[0].function.arguments === '{"city":"Jakarta"}', "expected JSON arguments");
});

await scenario("429: shared model breaker honors Retry-After but leaves other models healthy", async () => {
  mockProvider.plan = (call) => call.body.model === openaiKey[1] ? "429" : "normal";
  const started = Date.now();
  assert(await accepted() === "openai,anthropic", "expected fallback after 429");
  const state = targetHealth();
  assert(state?.state === "open" && state.status === 429, "expected 429 breaker");
  assert(state.open_until >= started + 45_000 && state.open_until === state.hard_until, "expected a full 45s Retry-After hold");

  const before = mockProvider.calls.length;
  const blocked = await chat("openai-only");
  assert(blocked.status === 429, `expected short-circuited 429, got ${blocked.status}`);
  const retryAfter = Number(blocked.headers.get("Retry-After"));
  assert(retryAfter > 0 && retryAfter <= 45, "expected remaining Retry-After in the client response");
  assert(!(await blocked.text()).includes("do-not-expose"), "429 body must not leak to client");
  assert(mockProvider.calls.length === before, "Retry-After must not be bypassed even when all targets are open");
  assert(await accepted("openai/other") === "openai", "Retry-After should not block other models on the account");
});

await scenario("500: all providers fail → generic 502, no upstream body or secrets anywhere", async () => {
  mockProvider.setMode("500");
  const res = await chat("combo");
  assert(res.status === 502, `expected 502, got ${res.status}`);
  const text = await res.text();
  assert(!text.includes("raw-upstream-secret"), "upstream body leaked into response");
  assert(mockProvider.calls.length === 4, `expected two sends per provider, got ${mockProvider.calls.length}`);
  await ctx.flush();
  const allLogs = captured.join("\n");
  for (const secret of ["fake-openai-secret", "fake-anthropic-secret", TEST_TOKEN]) {
    assert(!text.includes(secret), `secret in response: ${secret.slice(0, 8)}…`);
    assert(!allLogs.includes(secret), `secret in logs: ${secret.slice(0, 8)}…`);
  }
  const rows = usageRows();
  assert(rows[0].error_code === "upstream_unavailable", `expected upstream_unavailable, got ${rows[0].error_code}`);
});

await scenario("hop guard: caps ingress, forwards on router calls and retry, rejects self origin", async () => {
  const savedKeys = ctx.env.PROVIDER_API_KEYS;
  ctx.sqlite.exec(`INSERT INTO provider_accounts (id, label, provider, secret_ref)
    VALUES ('local-agentrouter', 'AgentRouter local', 'agentrouter', 'test-agentrouter')`);
  ctx.env.PROVIDER_API_KEYS = JSON.stringify({ ...JSON.parse(savedKeys), "test-agentrouter": "fake-agentrouter-secret" });
  try {
    const model = "agentrouter/hop-probe";
    const headers = (count: string) => ({ ...authHeaders, "x-anyrouter-hop": count });
    for (const [count, status, code] of [
      ["3", 508, "routing_loop"], ["12", 508, "routing_loop"],
      ["-1", 400, "invalid_hop_count"], ["1, 2", 400, "invalid_hop_count"],
    ] as const) {
      const rejected = await chat(model, {}, { headers: headers(count) });
      assert(rejected.status === status, `unexpected status for hop ${count}: ${rejected.status}`);
      assert((await rejected.json()).error.code === code, "expected a clear hop error");
    }
    const rejectedCalls = mockProvider.calls.length;
    assert(rejectedCalls === 0, "rejected ingress must not reach any provider");

    mockProvider.plan = (call) => call.url.endsWith("/chat/completions") ? "requires-responses" : "normal";
    const routed = await chat(model, {}, { headers: headers("2") });
    assert(routed.status === 200, `expected router retry to succeed, got ${routed.status}`);
    const attempts = mockProvider.calls;
    assert(attempts.length === 2 && attempts[1]?.url.endsWith("/responses"), "expected retry against Responses API");
    assert(attempts.every((call) => call.headers["x-anyrouter-hop"] === "3"), "initial call and retry must receive hop + 1");

    mockProvider.reset();
    const catalog = await ctx.fetch("/v1/models", { headers: authHeaders });
    assert(catalog.status === 200, "expected model list");
    assert(mockProvider.calls.some((call) => call.provider === "agentrouter" && call.headers["x-anyrouter-hop"] === "1"), "initial router catalog hop must be 1");
    assert(mockProvider.calls.filter((call) => call.provider !== "agentrouter").every((call) => !call.headers["x-anyrouter-hop"]), "direct providers must not receive the hop header");

    mockProvider.reset();
    const self = await ctx.fetch("https://agentrouter.org/v1/chat/completions", {
      method: "POST", headers: authHeaders, body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }] }),
    });
    assert(self.status === 508 && (await self.json()).error.code === "routing_loop", "expected own-origin target to be rejected");
    assert(mockProvider.calls.length === 0, "own-origin target must not be fetched");
    ctx.kv.clear();
    const selfCatalog = await ctx.fetch("https://agentrouter.org/v1/models", { headers: authHeaders });
    assert(selfCatalog.status === 200 && mockProvider.calls.every((call) => call.provider !== "agentrouter"), "catalog must skip own-origin target");

    mockProvider.reset();
    const adminModels = await ctx.fetch("/admin/api/accounts/local-agentrouter/models", {
      headers: { Authorization: basic, "x-anyrouter-hop": "1" },
    });
    assert(adminModels.status === 200 && (await adminModels.json()).catalogOk, "expected admin catalog probe to succeed");
    assert(mockProvider.calls[0]?.headers["x-anyrouter-hop"] === "2", "admin catalog probe must also increment the hop");

    mockProvider.reset();
    const mcpChat = await ctx.fetch("/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", "x-api-key": TEST_TOKEN, "x-anyrouter-hop": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "chat_completion", arguments: { model, messages: [{ role: "user", content: "Hello" }] },
      } }),
    });
    assert(mcpChat.status === 200 && !(await mcpChat.json()).result.isError, "expected MCP chat to succeed with x-api-key");
    assert(mockProvider.calls[0]?.headers["x-anyrouter-hop"] === "2", "MCP chat must also increment the hop");
  } finally {
    ctx.sqlite.exec("DELETE FROM provider_accounts WHERE id = 'local-agentrouter'");
    ctx.env.PROVIDER_API_KEYS = savedKeys;
  }
});

await scenario("pirouter: sk-pi key chats via vendor/model ids and discovers the catalog", async () => {
  const savedKeys = ctx.env.PROVIDER_API_KEYS;
  ctx.sqlite.exec(`INSERT INTO provider_accounts (id, label, provider, secret_ref)
    VALUES ('local-pirouter', 'PiRouter local', 'pirouter', 'test-pirouter')`);
  ctx.env.PROVIDER_API_KEYS = JSON.stringify({ ...JSON.parse(savedKeys), "test-pirouter": "sk-pi-test-key" });
  mockProvider.catalogs.set("pirouter", { data: [{ id: "openai/gpt-6.2-astra-free", context_length: 128000 }] });
  try {
    const res = await chat("pirouter/openai/gpt-6.2-astra-free", { messages: [{ role: "user", content: "Hello!" }] });
    assert(res.status === 200, `pirouter chat failed: ${res.status}`);
    const body = await res.json();
    assert(body.model === "pirouter/openai/gpt-6.2-astra-free", `client model must be rewritten to the alias, got ${body.model}`);
    assert(body.choices?.[0]?.message?.content === "mock hello", "pirouter chat must return the upstream reply");
    const call = mockProvider.calls.find((c) => c.provider === "pirouter");
    assert(call?.url === "https://api.pirouter.ai/v1/chat/completions", `unexpected pirouter url: ${call?.url}`);
    assert(call?.headers["authorization"] === "Bearer sk-pi-test-key", "pirouter must receive the sk-pi Bearer key");
    assert(call?.body?.model === "openai/gpt-6.2-astra-free", `upstream model must be the vendor/model id, got ${call?.body?.model}`);
    assert(call?.headers["x-anyrouter-hop"] === "1", "pirouter is a router provider: hop header must be incremented");
    ctx.sqlite.exec("UPDATE provider_accounts SET model_prefix='pi' WHERE id='local-pirouter'");
    const renamed = await chat("pi/openai/gpt-6.2-astra-free", { messages: [{ role: "user", content: "Hello!" }] });
    assert((await renamed.json()).model === "pi/openai/gpt-6.2-astra-free", "custom prefix must retain the nested model ID");

    mockProvider.reset();
    mockProvider.catalogs.set("pirouter", { data: [{ id: "openai/gpt-6.2-astra-free", context_length: 128000 }] });
    const adminModels = await ctx.fetch("/admin/api/accounts/local-pirouter/models", {
      headers: { Authorization: basic },
    });
    assert(adminModels.status === 200 && (await adminModels.json()).catalogOk, "pirouter catalog probe must succeed");
    assert(mockProvider.calls.some((c) => c.provider === "pirouter" && c.url === "https://api.pirouter.ai/v1/models"), "catalog must be fetched from pirouter /v1/models");
  } finally {
    ctx.sqlite.exec("DELETE FROM provider_accounts WHERE id = 'local-pirouter'");
    ctx.env.PROVIDER_API_KEYS = savedKeys;
    mockProvider.catalogs.delete("pirouter");
  }
});

await scenario("upstream status: 413 and 422 retained; 408 mapped to sanitized 504", async () => {
  for (const [upstream, status, code, type] of [
    ["413", 413, "provider_rejected_request", "invalid_request_error"],
    ["422", 422, "provider_rejected_request", "invalid_request_error"],
    ["408", 504, "upstream_timeout", "api_error"],
  ] as const) {
    mockProvider.reset(upstream);
    const res = await chat("combo");
    const { error } = await res.json();
    assert(res.status === status, `upstream ${upstream}: expected ${status}, got ${res.status}`);
    assert(error.code === code && error.type === type && typeof error.message === "string", "expected OpenAI error shape");
    assert(!error.message.includes("raw-upstream-secret"), "upstream response content must not leak");
    assert(mockProvider.calls.length === (upstream === "408" ? 2 : 1), "client rejections must not be retried or sent to the fallback");
    await ctx.flush();
    if (upstream !== "408") assert(!targetHealth(), "client rejections must not change breaker state");
  }
});

await scenario("breaker: transient failures open it, a failed probe backs off, and exactly one half-open probe recovers", async () => {
  await withClock(async (advance) => {
    mockProvider.plan = (call) => call.body.model === openaiKey[1] ? "500" : "normal";
    assert(await accepted() === "openai,openai,anthropic", "first failure should retry then fall back");
    const first = targetHealth();
    assert(first?.state === "closed" && first.consecutive_failures === 1, "first failure should count without opening");
    for (let i=1;i<4;i++) assert(await accepted() === 'openai,openai,anthropic' && targetHealth()?.state === 'closed', 'minimum sample size');
    const beforeOpen = Date.now();
    assert(await accepted() === "openai,openai,anthropic", "fifth failure should fall back");
    const open = targetHealth();
    assert(open?.state === "open" && open.backoff_level === 0, "fifth failure opens base breaker");
    assert(open.open_until >= beforeOpen + 10_000 && open.open_until <= Date.now() + 12_000, "first open should be 10s plus jitter");
    assert(await accepted() === "anthropic", "open target must be skipped while fallback is healthy");
    assert(await accepted("openai/other") === "openai", "health must be scoped by account and model");

    advance(open.open_until - Date.now() + 1);
    const beforeReopen = Date.now();
    assert(await accepted() === "openai,openai,anthropic", "expired target must get a probe and fall back if it fails");
    const reopened = targetHealth();
    assert(reopened?.state === "open" && reopened.backoff_level === 1, "failed probe must increase backoff");
    assert(reopened.open_until >= beforeReopen + 20_000 && reopened.open_until <= Date.now() + 24_000, "expected doubled backoff plus jitter");

    advance(reopened.open_until - Date.now() + 1);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stub = coordinator();
    const stale = stub.snapshot([openaiKey, anthropicKey]);
    const snapshot = stub.snapshot;
    mockProvider.plan = async (call) => {
      if (call.provider === "openai") {
        entered.resolve();
        await release.promise;
      }
      return "normal";
    };
    const recovery = accepted();
    try {
      await within(entered.promise, "half-open probe should enter provider");
      assert(targetHealth()?.state === "half_open", "probe must claim a lease before fetch");
      // Give the concurrent request the pre-claim view another isolate could have cached.
      invalidateRoutingHealth(ctx.env);
      stub.snapshot = () => stale;
      assert(await within(accepted(), "concurrent fallback while probe is pending") === "anthropic", "DO must reject a second probe even with stale health");
    } finally {
      stub.snapshot = snapshot;
      release.resolve();
      await recovery;
    }
    const closed = targetHealth();
    assert(closed?.state === "closed" && closed.consecutive_failures === 0 && closed.backoff_level === 0 && closed.open_until === 0,
      "successful probe should reset the breaker");
    advance(5_001);
    assert(await accepted() === "openai", "recovered target should be first after the other isolate refreshes");
  });
});

await scenario("breaker: when all targets are open, probe the one that reopens soonest", async () => {
  await withClock(async (advance) => {
    mockProvider.setMode("network-error");
    // Open the second-priority target first so this cannot pass by just using priority order.
    for (const alias of ["claude-only", "openai-only"]) {
      for (let i = 0; i < 5; i++) {
        const response = await chat(alias);
        assert(response.status === 502 && !(await response.text()).includes("raw-upstream-secret"), "network errors should be sanitized 502s");
        await ctx.flush();
      }
      advance(3_000);
    }
    const first = targetHealth(anthropicKey);
    const second = targetHealth();
    assert(first?.state === "open" && second?.state === "open" && first.open_until < second.open_until, "expected two soft-open targets with different deadlines");
    mockProvider.setMode("normal");
    assert(await accepted() === "anthropic", "all-open fallback must select the earliest deadline");
    assert(targetHealth(anthropicKey)?.state === "closed" && targetHealth()?.state === "open", "only the probed target recovers");
  });
});

await scenario("breaker: exponential backoff caps at ten minutes but accepts a longer HTTP-date Retry-After", async () => {
  await withClock(async (advance) => {
    mockProvider.setMode("500");
    for (let i = 0; i < 11; i++) {
      const started = Date.now();
      const response = await chat("openai-only");
      assert(response.status === 502, "expected sanitized transient failure");
      await response.text();
      await ctx.flush();
      const state = targetHealth();
      if (state?.state === "open") {
        assert(state.open_until - Date.now() <= 600_000, "exponential backoff must never exceed ten minutes");
        if (i === 10) assert(state.open_until >= started + 600_000, "backoff must reach the ten-minute cap");
        advance(state.open_until - Date.now() + 1);
      }
    }
    const retryAt = Math.ceil(Date.now() / 1000) * 1000 + 1_200_000;
    mockProvider.plan = () => new Response(null, { status: 429, headers: { "Retry-After": new Date(retryAt).toUTCString() } });
    const response = await chat("openai-only");
    assert(response.status === 429, "expected rate-limit response");
    await response.text();
    await ctx.flush();
    assert(targetHealth()?.open_until === retryAt, "a longer Retry-After date must override the backoff cap");
  });
});

await scenario("reauth: 401/403 fall back and put the account in needsReauth for 30 minutes", async () => {
  for (const mode of ["401", "403"] as const) {
    const started = Date.now();
    mockProvider.plan = (call) => call.provider === "openai" ? mode : "normal";
    assert(await accepted() === "openai,anthropic", "auth errors should fall back");
    const config = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic } });
    assert(config.status === 200, "expected admin account config");
    const { accounts } = await config.json() as AdminConfig;
    const account = accounts.find(({ id }) => id === OPENAI_ACCOUNT);
    assert(account?.needsReauth && account.cooldownStatus === Number(mode), "admin should flag the auth failure");
    assert(account.cooldownUntilMs !== null && account.cooldownUntilMs >= started + 30 * 60_000, "auth hold should last 30 minutes");
    mockProvider.plan = null;
    const before = mockProvider.calls.length;
    const blocked = await chat("openai/other");
    assert(blocked.status === 503 && mockProvider.calls.length === before, "auth hold should block all models on that account");
    coordinator().clearAccount(OPENAI_ACCOUNT);
    invalidateRoutingHealth(ctx.env);
  }
});

await scenario("classified 4xx: short content hold, ten-minute model hold, and one fallback for other 4xx", async () => {
  await withClock(async (advance) => {
    for (const [mode, status, delay] of [["content-blocked", 400, 12_000], ["model-not-found", 404, 600_000]] as const) {
      mockProvider.plan = (call) => call.body.model === openaiKey[1] ? mode : "normal";
      const started = Date.now();
      assert(await accepted() === "openai,anthropic", `${mode} should fall back`);
      const state = targetHealth();
      assert(state?.state === "open" && state.status === status && state.backoff_level === 0 && state.consecutive_failures === 0,
        `expected ${mode} to hold only this model without breaker escalation`);
      assert(state.open_until >= started + delay && state.open_until <= Date.now() + delay && state.open_until === state.hard_until, "unexpected hold duration");
      assert(coordinator().snapshot([openaiKey]).accounts.length === 0, "model/content holds must not mark an account as needing reauth");
      assert(await accepted("openai/other") === "openai", "the hold must not block a different model on the account");
      mockProvider.plan = null;
      assert(await accepted() === "anthropic", "held target must be skipped");
      advance(state.open_until - Date.now() + 1);
      assert(await accepted() === "openai", "target should recover after its hold expires");
    }
  });

  ctx.sqlite.prepare("INSERT INTO model_routes (model_id, priority, account_id, upstream_model) VALUES ('combo', 3, ?, 'third-target')").run(OPENAI_ACCOUNT);
  try {
    mockProvider.reset();
    mockProvider.plan = (call) => call.body.model === openaiKey[1] ? new Response("Endpoint not found", { status: 404 }) : "500";
    const result = await chat("combo");
    assert(result.status === 502 && mockProvider.calls.map(({ provider }) => provider).join(",") === "openai,anthropic,anthropic",
      "an unclassified 4xx permits only one fallback");
    assert(targetHealth()?.state === "closed", "a generic HTTP 404 must not cool down the model");
  } finally {
    ctx.sqlite.exec("DELETE FROM model_routes WHERE model_id = 'combo' AND upstream_model = 'third-target'");
  }
});

await scenario("priority: preserves stored order and uses stable rendezvous hashing only for ties", async () => {
  const choose = (prompt: string) => accepted("combo", { messages: [{ role: "user", content: prompt }] });
  const prompts = Array.from({ length: 16 }, (_, i) => `Prompt ${i}`);
  for (const prompt of prompts) assert(await choose(prompt) === "openai", "priority must win over affinity");
  ctx.sqlite.exec("UPDATE model_routes SET priority = 1 WHERE model_id = 'combo'");
  try {
    const chosen = new Set<string>();
    const largePrompt = "abc ".repeat(230000);
    assert(await choose(largePrompt) === await choose(largePrompt), "large tied requests must remain sticky");
    for (const prompt of prompts) {
      const first = await choose(prompt);
      chosen.add(first);
      assert(await choose(prompt) === first, "equal-priority ranking must be sticky to the prompt");
    }
    assert(chosen.size === 2, "rendezvous hashing should distribute equal-priority targets");
  } finally {
    ctx.sqlite.prepare("UPDATE model_routes SET priority = 2 WHERE model_id = 'combo' AND account_id = ?").run(ANTHROPIC_ACCOUNT);
  }
});

await scenario("round robin: alternates with one batched DO read on cold requests and cached health for 5s", async () => {
  await withStrategy("round_robin", () => withClock(async (advance) => {
    const stub = coordinator();
    const snapshot = stub.snapshot;
    const sizes: number[] = [];
    stub.snapshot = (keys, combo) => {
      sizes.push(keys.length);
      return snapshot.call(stub, keys, combo);
    };
    try {
      for (const provider of ["openai", "anthropic", "openai", "anthropic"]) {
        assert(await accepted() === provider, `expected ${provider} on its round-robin turn`);
      }
      assert(sizes.join(",") === "2", "expected one snapshot containing both targets across all warm requests");
      advance(5_001);
      assert(await accepted() === "openai" && sizes.join(",") === "2,2", "expired cache should refresh both targets with one read and preserve counter");
    } finally { stub.snapshot = snapshot; }
  }));
});

await scenario("weighted: admin saves strategy and weights; first choices follow an approximate 9:1 distribution", async () => {
  const update = (strategy: string, weight: number) => ctx.fetch("/admin/api/combos/combo", {
    method: "PUT", headers: { Authorization: basic, Origin: "https://local.test", "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true, strategy, routes: [
      { accountId: openaiKey[0], upstreamModel: openaiKey[1], weight },
      { accountId: anthropicKey[0], upstreamModel: anthropicKey[1], weight: 1 },
    ] }),
  });
  assert((await update("unknown", 9)).status === 400 && (await update("weighted", 0)).status === 400, "invalid strategy or weight must be rejected");
  assert((await update("weighted", 9)).status === 200, "could not set weighted strategy");
  const random = Math.random;
  try {
    const config = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic } });
    const combo = ((await config.json()) as AdminConfig).combos.find(({ id }) => id === "combo");
    assert(combo?.strategy === "weighted" && combo.routes.map(({ weight }) => weight).join(",") === "9,1", "strategy and weights must round-trip");
    let seed = 42;
    Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    let primary = 0;
    for (let i = 0; i < 100; i++) if (await accepted() === "openai") primary++;
    assert(primary >= 80 && primary <= 98, `expected weighted random ~90/100 primary choices, got ${primary}`);
  } finally {
    Math.random = random;
    await update("priority", 1);
  }
});

await scenario("fastest: explores unsampled targets, throttles TTFB writes, and reorders by EWMA", async () => {
  await withStrategy("fastest", () => withClock(async (advance) => {
    mockProvider.plan = (call) => { advance(call.provider === "openai" ? 120 : 10); return "normal"; };
    assert(await accepted() === "openai", "first unsampled target should use stored priority");
    assert(await accepted() === "anthropic", "optimistic default should explore the other target");
    const first = targetHealth()?.ttfb_ms;
    const fast = targetHealth(anthropicKey);
    assert(first && fast?.ttfb_ms && first > fast.ttfb_ms, "expected distinct initial latency samples");
    assert(await accepted() === "anthropic" && targetHealth(anthropicKey)?.sampled_at === fast.sampled_at, "fastest wins without a second write inside sample interval");
    advance(10_001);
    mockProvider.plan = (call) => { advance(call.provider === "openai" ? 5 : 500); return "normal"; };
    await accepted("openai-only");
    await accepted("claude-only");
    const ewma = targetHealth()?.ttfb_ms;
    assert(ewma !== undefined && ewma !== null && Math.abs(ewma - (0.7 * first + 0.3 * 5)) < 15, "expected α=0.3 EWMA, not just the newest sample");
    assert(await accepted() === "openai", "reversing measured latency should reverse target order");
    advance(60_001);
    assert(await accepted() === "openai" && await accepted() === "anthropic", "stale latency must allow fresh exploration");
  }));
});

await scenario("capabilities and cheapest: filter tools/context before ranking, keep unknown, choose free first", async () => {
  mockProvider.catalogs.set("openai", { data: [{ id: openaiKey[1], supports_tools: false, context_length: 200,
    pricing: { prompt: "0.000002", completion: "0.000008" } }] });
  mockProvider.catalogs.set("anthropic", { data: [{ id: anthropicKey[1], supported_parameters: ["tools"], context_length: 1000,
    pricing: { prompt: "0", completion: "0" } }] });
  const catalog = await ctx.fetch("/v1/models", { headers: authHeaders });
  assert(catalog.status === 200, "could not prime catalog metadata");
  await catalog.text();
  await ctx.flush();
  mockProvider.reset();
  const tools = [{ type: "function", function: { name: "lookup" } }];
  assert(await accepted("combo", { tools }) === "anthropic", "known non-tool target must not be attempted");
  assert(await accepted("combo", { max_tokens: 200 }) === "anthropic", "skip context windows with no room for output after the safety margin");
  assert(await accepted("combo", { max_completion_tokens: 1000 }) === "anthropic" && mockProvider.calls.at(-1)?.body.max_tokens === 742,
    "clamp the requested output to the remaining context: 1000 - 2 prompt tokens - 256 margin");
  assert(await accepted("openai/other", { tools, max_tokens: 1200 }) === "openai", "unknown metadata must not exclude a target");
  const before = mockProvider.calls.length;
  const noFit = await chat("combo", { max_tokens: 1, messages: [{ role: "user", content: "a".repeat(4000) }] });
  assert(noFit.status === 400 && (await noFit.json()).error.code === "no_capable_target" && mockProvider.calls.length === before,
    "requests with no capable targets must fail before fetch");
  assert(await accepted() === "openai", "default strategy must honor stored priority");
  const { body } = mockProvider.calls.at(-1)!;
  assert(!("max_tokens" in body) && !("max_completion_tokens" in body), "OpenAI-compatible adapters must not add a token limit");
  await withStrategy("cheapest", async () => {
    assert(await accepted() === "anthropic", "known free model must beat a paid model regardless of priority");
  });
});

await scenario("DO outage: one failed snapshot does not prevent routing or poison the cache", async () => {
  const stub = coordinator();
  stub.recordOutcome(openaiKey, { startedAt: Date.now(), probeId: null,
    outcome: { kind: "transient", status: 429, retryUntil: Date.now() + 60_000 } });
  const snapshot = stub.snapshot;
  let reads = 0;
  stub.snapshot = () => { reads++; throw new Error("simulated DO outage"); };
  try {
    assert(await accepted() === "openai" && reads === 1, "failed snapshot must treat candidates as healthy");
  } finally { stub.snapshot = snapshot; }
  assert(await accepted() === "anthropic", "snapshot failure must not prevent a fresh read on the next request");
});

await scenario("slow: client abort during upstream wait → 499, no cooldown pollution", async () => {
  mockProvider.setMode("slow");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  const started = Date.now();
  const res = await chat("openai-only", {}, { signal: controller.signal });
  clearTimeout(timer);
  assert(Date.now() - started < 4_000, "abort should cut the 60s mock sleep promptly");
  assert(res.status === 499, `expected 499 client_disconnected, got ${res.status}`);
  await ctx.flush();
  assert(!targetHealth()?.consecutive_failures,
    "client abort must not cool the account down");
});

await scenario("dropped: mid-stream drop → partial text + stream_incomplete, no [DONE], no fallback", async () => {
  mockProvider.setMode("dropped");
  const res = await chat("openai-only", { stream: true });
  assert(res.status === 200, `expected committed 200, got ${res.status}`);
  const text = await res.text();
  assert(text.includes('"content":"mock "'), "expected first chunk to reach client");
  assertIncomplete(text);
  assert(mockProvider.calls.length === 1, "committed stream cannot fall back");
  await ctx.flush();
  const stream = JSON.parse(usageRows().at(-1).attempts)[0].stream;
  assert(stream.abortSide === 'upstream' && stream.bytesStreamed > 0 && stream.requestBytes > 0, 'expected stream diagnostics');
});

await scenario("validation: bad JSON, unknown/disabled/empty model, search=native, unknown params", async () => {
  const bad = await ctx.fetch("/v1/chat/completions", {
    method: "POST",
    headers: authHeaders,
    body: "{",
  });
  assert(bad.status === 400 && (await bad.json()).error.code === "invalid_json", "expected 400 invalid_json");

  assert((await chat("no-such-model")).status === 404, "unknown model → 404");
  assert((await chat("disabled")).status === 404, "disabled model → 404");
  const empty = await chat("empty");
  assert(empty.status === 503 && (await empty.json()).error.code === "no_provider", "empty combo → 503 no_provider");

  const native = await chat("openai-only", { search: "native" });
  assert(native.status === 400, "search=native → 400");

  // Current behaviour (see review): top-level schema is z.object, not strict,
  // so unknown parameters are silently stripped instead of rejected, and the
  // declared response_format is forwarded to OpenAI-compatible providers.
  mockProvider.reset("normal");
  const res = await chat("openai-only", { bogus_param: 1, response_format: { type: "json_object" } });
  assert(res.status === 200, `unknown-param request currently succeeds, got ${res.status}`);
  assert(mockProvider.calls[0].body.bogus_param === undefined, "unknown param stripped before upstream");
  assert(mockProvider.calls[0].body.response_format !== undefined, "response_format forwarded today");
});

await scenario("schema: nested extras stripped; max_completion_tokens wins", async () => {
  const res = await chat("openai-only", {
    max_tokens: 7, max_completion_tokens: 11,
    messages: [
      { role: "user", extra: true, content: [{ type: "text", text: "Hello", extra: true }] },
      { role: "assistant", extra: true, tool_calls: [{ id: "call_test", type: "function", extra: true, function: { name: "weather", arguments: "{}", extra: true } }] },
      { role: "tool", content: "sunny", tool_call_id: "call_test", extra: true },
    ],
    tools: [{ type: "function", extra: true, function: { name: "weather", extra: true, parameters: { type: "object" } } }],
    tool_choice: { type: "function", extra: true, function: { name: "weather", extra: true } },
  });
  assert(res.status === 200, `expected nested extras accepted, got ${res.status}`);
  const body = mockProvider.calls[0]?.body;
  assert(body?.max_completion_tokens === 11 && !("max_tokens" in body), "only winning token limit should reach upstream");
  assert(!JSON.stringify(body).includes('"extra"'), "unknown fields should be stripped at every typed boundary");
  assert(body.messages[0].content[0].text === "Hello" && body.messages[1].tool_calls[0].function.arguments === "{}", "known message fields must survive");
  assert(body.tools[0].function.parameters.type === "object" && body.tool_choice.function.name === "weather", "known tool fields must survive");
  const legacy = await chat("openai-only", { max_tokens: 7 });
  assert(legacy.status === 200 && mockProvider.calls[1]?.body.max_tokens === 7, "legacy token limit should work by itself");
});

await scenario("admin: Basic auth, config contains no secrets, cooldown reset works", async () => {
  const anon = await ctx.fetch("/admin/api/config");
  assert(anon.status === 401, `expected 401, got ${anon.status}`);

  const wrong = await ctx.fetch("/admin/api/config", {
    headers: { Authorization: `Basic ${btoa("admin:wrong")}` },
  });
  assert(wrong.status === 401, "wrong password → 401");

  const ok = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic } });
  assert(ok.status === 200, `expected 200, got ${ok.status}`);
  const text = await ok.text();
  for (const secret of ["fake-openai-secret", "fake-anthropic-secret", TEST_TOKEN]) {
    assert(!text.includes(secret), "secret leaked into /api/config");
  }
  const config = JSON.parse(text);
  assert(config.accounts.length === 2 && config.combos.some((c: { id: string }) => c.id === "combo"),
    "config shape mismatch");

  await accepted("openai-only");
  mockProvider.setMode("401");
  assert((await chat("openai-only")).status === 502, "provider authentication failure must be sanitized");
  await ctx.flush();
  assert(coordinator().snapshot([openaiKey]).accounts.length === 1, "expected account reauth state before reset");
  const reset = await ctx.fetch(`/admin/api/accounts/${OPENAI_ACCOUNT}/reset-cooldown`, {
    method: "POST",
    headers: {
      Authorization: basic,
      Origin: "https://local.test",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert(reset.status === 200, `expected reset 200, got ${reset.status}`);
  const cleared = coordinator().snapshot([openaiKey]);
  assert(cleared.targets.length === 0 && cleared.accounts.length === 0, "admin reset must clear breaker and reauth state");
  mockProvider.setMode("normal");
  assert(await accepted("openai-only") === "openai", "admin reset must also invalidate the local health cache");
});

const messagesPath = "/v1/messages";
const responsesPath = "/v1/responses";
const userTurn = [{ role: "user", content: "Hello" }];
const claudeHeaders = { "x-api-key": TEST_TOKEN, "Content-Type": "application/json", "anthropic-version": "2023-06-01" };
const weatherSchema = { type: "object", properties: { city: { type: "string" } } };

await scenario("Messages: x-api-key, native system array, images, thinking, and filtered betas", async () => {
  const system = [{ type: "text", text: "Be concise", cache_control: { type: "ephemeral" } }, { type: "text", text: "Say hello" }];
  const messages = [{ role: "user", content: [{ type: "text", text: "Hello" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "eA==" } },
    { type: "image", source: { type: "url", url: "https://example.test/hello.png" } },
  ] }];
  const input = { model: "claude-only", max_tokens: 4096, messages, system, temperature: 0.4, stop_sequences: ["STOP"],
    thinking: { type: "enabled", budget_tokens: 1024 },
  };
  const res = await postProtocol(messagesPath, input, { ...claudeHeaders, "anthropic-beta": "unknown, interleaved-thinking-2025-05-14" });
  const data = await res.json();
  assert(res.status === 200 && data.type === "message" && data.role === "assistant" && data.model === "claude-only", "native message shape");
  assert(data.content[0]?.text === "mock hello" && data.stop_reason === "end_turn" && data.usage.input_tokens === 11, "native content or usage missing");
  const call = mockProvider.calls[0]!;
  assert(call.body.model === "upstream-claude" && JSON.stringify(call.body.system) === JSON.stringify(system), "native system array/cache metadata changed");
  assert(JSON.stringify(call.body.messages) === JSON.stringify(messages) && call.body.thinking.budget_tokens === 1024, "native image or thinking data changed");
  assert(call.body.temperature === 0.4 && call.body.stop_sequences[0] === "STOP" && call.body.max_tokens === 4096, "native generation settings changed");
  assert(call.headers["anthropic-version"] === "2023-06-01" && call.headers["anthropic-beta"] === "interleaved-thinking-2025-05-14" &&
    call.headers["x-api-key"] === "fake-anthropic-secret", "native headers should use stable version, supported betas and provider credential");

  const translated = await postProtocol(messagesPath, { ...input, model: "openai-only" });
  const chatBody = mockProvider.calls[1]?.body;
  const result = await translated.json();
  assert(translated.status === 200 && result.content[0]?.text === "mock hello" && result.usage.output_tokens === 7,
    "Chat upstream must translate to Anthropic JSON");
  assert(chatBody.messages[0].content[0].text === "Be concise" && !chatBody.messages[0].content[0].cache_control &&
    chatBody.messages[1].content[1]?.image_url.url === "data:image/png;base64,eA==" &&
    chatBody.messages[1].content[2]?.image_url.url === "https://example.test/hello.png" && !chatBody.thinking,
    "translated system, image, or provider-specific field is wrong");

  const unauthorized = await postProtocol(messagesPath, input, { "Content-Type": "application/json" });
  assert(unauthorized.status === 401 && JSON.stringify(await unauthorized.json()) === JSON.stringify({ type: "error", error: {
    type: "authentication_error", message: "Missing or invalid router API key",
  } }), "Anthropic auth errors must use the Anthropic envelope");
});

await scenario("Messages: translated tool_use and tool_result round trip", async () => {
  const tools = [{ name: "get_weather", input_schema: weatherSchema }];
  const input = { model: "openai-only", max_tokens: 128, system: "Use a tool", tools, tool_choice: { type: "tool", name: "get_weather", disable_parallel_tool_use: true } };
  mockProvider.setMode("toolcalls");
  const first = await postProtocol(messagesPath, { ...input, messages: userTurn });
  const result = await first.json();
  const block = result.content[0];
  assert(first.status === 200 && result.stop_reason === "tool_use" && block.type === "tool_use" && block.input.city === "Jakarta", "expected Anthropic tool call");
  const outbound = mockProvider.calls[0]?.body;
  assert(outbound.messages[0].content === "Use a tool" && outbound.tool_choice.function.name === "get_weather" && outbound.parallel_tool_calls === false,
    "Anthropic system string or named tool choice was not translated");
  mockProvider.setMode("normal");
  const next = await postProtocol(messagesPath, { ...input, messages: [...userTurn,
    { role: "assistant", content: result.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: block.id, content: [{ type: "text", text: "Sunny" }] }] },
  ] });
  const history = mockProvider.calls[1]?.body.messages;
  assert(next.status === 200 && (await next.json()).content[0].text === "mock hello", "tool result follow-up should succeed");
  assert(history[2].tool_calls[0].id === block.id && history[3].role === "tool" && history[3].tool_call_id === block.id &&
    history[3].content === "Sunny", "tool result lost its call id, role or text");
});

await scenario("Messages streaming: thinking, text and input JSON deltas with usage and a terminal event", async () => {
  for (const mode of ["thinking", "toolcalls"] as const) {
    mockProvider.setMode(mode);
    const res = await postProtocol(messagesPath, { model: "openai-only", max_tokens: 128, messages: userTurn, stream: true });
    const sse = namedPackets(await res.text());
    assert(res.status === 200 && sse[0]?.type === "message_start" && sse.at(-1)?.type === "message_stop", "invalid message stream envelope");
    const change = sse.at(-2);
    assert(change.type === "message_delta" && change.usage.input_tokens === 11 && change.usage.output_tokens === 7, "missing final token usage");
    const deltas = sse.filter((event) => event.type === "content_block_delta").map(({ delta }) => delta);
    if (mode === "thinking") {
      assert(deltas[0]?.type === "thinking_delta" && deltas.filter((delta) => delta.type === "text_delta").map(({ text }) => text).join("") === "mock hello",
        "thinking and text should be separate deltas");
      assert(change.delta.stop_reason === "end_turn", "wrong text stop reason");
    } else {
      assert(JSON.parse(deltas.map((delta) => delta.partial_json).join("")).city === "Jakarta" && change.delta.stop_reason === "tool_use",
        "streamed tool input/stop reason is wrong");
    }
    assert(sse.filter((event) => event.type === "content_block_start").length === sse.filter((event) => event.type === "content_block_stop").length,
      "all content blocks must close");
  }
});

await scenario("Messages streaming: native bytes stay intact and pings only follow a complete SSE frame", async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  mockProvider.plan = () => new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const frame = 'event: message_start\r\ndata: { "type": "message_start", "message": { "id": "msg_native", "model": "upstream-claude" } }\r\n\r\n';
  const tail = 'event: future_event\r\ndata: {"type":"future_event","memo":"native π"}\r\n\r\nevent: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n';
  ctx.env.SSE_KEEP_ALIVE_MS = "25";
  source.enqueue(encoder.encode(frame.slice(0, -1)));
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await postProtocol(messagesPath, { model: "claude-only", max_tokens: 128, messages: userTurn, stream: true });
    assert(res.status === 200 && res.body, "native stream did not start");
    reader = res.body.getReader();
    assert(decoder.decode((await within(reader.read(), "native first bytes")).value) === frame.slice(0, -1), "native bytes were parsed or rewritten");
    let arrived = false;
    const pending = reader.read().then((packet) => { arrived = true; return packet; });
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert(!arrived, "a ping must not be inserted in the middle of CRLF framing");
    source.enqueue(encoder.encode(frame.slice(-1)));
    assert(decoder.decode((await within(pending, "native frame remainder")).value) === frame.slice(-1), "native delimiter changed");
    const ping = decoder.decode((await within(reader.read(), "native idle ping")).value);
    assert(namedPackets(ping)[0]?.type === "ping", "expected ping at a safe frame boundary");
    source.enqueue(encoder.encode(tail));
    source.close();
    assert(decoder.decode((await within(reader.read(), "native tail")).value) === tail && (await reader.read()).done, "native events or UTF-8 changed");
  } finally {
    delete ctx.env.SSE_KEEP_ALIVE_MS;
    await reader?.cancel();
  }
});

await scenario("count_tokens: local chars/4 estimate; no provider call", async () => {
  const input = { model: "no-such-upstream", system: [{ type: "text", text: "1234" }], messages: [{ role: "user", content: "5678" }] };
  const first = await postProtocol(`${messagesPath}/count_tokens`, input, claudeHeaders);
  assert(first.status === 200 && (await first.json()).input_tokens === 2, "expected two estimated input tokens");
  const tools = await postProtocol(`${messagesPath}/count_tokens`, { ...input, tools: [{ name: "get_weather", input_schema: weatherSchema }] }, claudeHeaders);
  assert(tools.status === 200 && (await tools.json()).input_tokens > 2 && mockProvider.calls.length === 0, "count estimate should include tools without contacting providers");
});

await scenario("Responses: text, ordered SSE, usage, and a clear previous_response_id rejection", async () => {
  const input = { model: "openai-only", input: "Hello", instructions: "Be brief", max_output_tokens: 64, store: true };
  const res = await postProtocol(responsesPath, input);
  const data = await res.json();
  assert(res.status === 200 && data.status === "completed" && data.object === "response" && data.model === "openai-only" && data.store === false, "invalid response object");
  assert(data.output[0].content[0].text === "mock hello" && data.usage.input_tokens === 11 && data.usage.total_tokens === 18, "wrong response text or usage");
  const outbound = mockProvider.calls[0]?.body;
  assert(outbound.messages[0].role === "system" && outbound.messages[0].content === "Be brief" && outbound.max_completion_tokens === 64 &&
    !("store" in outbound), "instructions/token limit should translate, store must be ignored");

  const stream = await postProtocol(responsesPath, { ...input, stream: true });
  const events = namedPackets(await stream.text());
  assert(stream.status === 200 && events.map((event) => event.type).join(",") === [
    "response.created", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.delta",
    "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed",
  ].join(","), "Responses SSE events out of order");
  assert(events.every((event, index) => event.sequence_number === index) && events[0].response.id === events.at(-1).response.id &&
    events.at(-1).response.usage.output_tokens === 7, "Responses event identity or usage is wrong");
  const invalid = await postProtocol(responsesPath, { model: input.model, previous_response_id: data.id });
  const { error } = await invalid.json();
  assert(invalid.status === 400 && error.param === "previous_response_id" && error.message.includes("not supported") && mockProvider.calls.length === 2,
    "previous_response_id must fail clearly before provider fetch");
});

await scenario("Responses: function call JSON and streaming round trip with function_call_output", async () => {
  const tool = { type: "function", name: "get_weather", parameters: weatherSchema };
  const input = { model: "openai-only", tools: [tool], tool_choice: { type: "function", name: tool.name },
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Weather?" }] }],
  };
  mockProvider.setMode("toolcalls");
  const res = await postProtocol(responsesPath, input);
  const result = await res.json();
  const call = result.output[0];
  assert(res.status === 200 && call.type === "function_call" && call.call_id === "call_mock" && JSON.parse(call.arguments).city === "Jakarta",
    "response did not include a usable function call");
  const stream = await postProtocol(responsesPath, { ...input, stream: true });
  const events = namedPackets(await stream.text());
  const added = events.find((event) => event.type === "response.output_item.added");
  const deltas = events.filter((event) => event.type === "response.function_call_arguments.delta");
  assert(stream.status === 200 && deltas.length === 2 && deltas.every((event) => event.item_id === added.item.id && event.output_index === added.output_index) &&
    JSON.parse(deltas.map((event) => event.delta).join("")).city === "Jakarta", "Responses function deltas must use one stable item id and index");
  assert(events.at(-2)?.type === "response.output_item.done" && events.at(-1)?.response.output[0].call_id === call.call_id,
    "Responses function call was not finalized");

  mockProvider.setMode("normal");
  const next = await postProtocol(responsesPath, { ...input, input: [...input.input, call, { type: "function_call_output", call_id: call.call_id, output: "Sunny" }] });
  const history = mockProvider.calls[2]?.body.messages;
  assert(next.status === 200 && (await next.json()).output[0].content[0].text === "mock hello", "function output follow-up failed");
  assert(history[1].tool_calls[0].id === call.call_id && history[2].role === "tool" && history[2].tool_call_id === call.call_id &&
    history[2].content === "Sunny", "function output lost its call id or text");
});

await scenario("models: known target metadata aggregates per alias; unknown values are omitted", async () => {
  mockProvider.catalogs.set("openai", { data: [{ id: openaiKey[1], context_length: 32768, supports_tools: true,
    supports_vision: true, supported_parameters: ["tools", "reasoning"],
  }] });
  mockProvider.catalogs.set("anthropic", { data: [{ id: anthropicKey[1], max_input_tokens: 16384,
    capabilities: { image_input: { supported: false }, thinking: { supported: false } },
  }] });
  ctx.sqlite.exec("INSERT INTO models (id) VALUES ('metadata-unknown')");
  ctx.sqlite.prepare("INSERT INTO model_routes (model_id, priority, account_id, upstream_model) VALUES ('metadata-unknown', 1, ?, 'unlisted')").run(OPENAI_ACCOUNT);
  try {
    const res = await ctx.fetch("/v1/models", { headers: authHeaders });
    const { data } = await res.json();
    const combo = data.find(({ id }: { id: string }) => id === "combo");
    const unknown = data.find(({ id }: { id: string }) => id === "metadata-unknown");
    assert(res.status === 200 && combo?.context_length === 16384 && combo.capabilities.tools === true &&
      combo.capabilities.vision === false && combo.capabilities.reasoning === false, "combo must report the minimum known context/capabilities");
    assert(unknown && !("context_length" in unknown) && !("capabilities" in unknown), "missing metadata must not be guessed");
    const noThinking = await postProtocol(messagesPath, { model: "claude-only", max_tokens: 2048, messages: userTurn,
      thinking: { type: "enabled", budget_tokens: 1024 },
    });
    assert(noThinking.status === 200 && !("thinking" in mockProvider.calls.at(-1)?.body), "do not forward thinking to a known unsupported native model");
  } finally { ctx.sqlite.exec("DELETE FROM models WHERE id = 'metadata-unknown'"); }
});

await scenario("coding endpoints: shared fallback/cooldowns, immediate 422, and no replay after a stream starts", async () => {
  for (const [path, params] of [[messagesPath, { max_tokens: 128, messages: userTurn }], [responsesPath, { input: "Hello" }]] as const) {
    const input = { model: "combo", ...params };
    for (const mode of ["500", "429", "401", "content-blocked", "422", "dropped"] as const) {
      await ctx.flush();
      coordinator().clearAccount(OPENAI_ACCOUNT);
      invalidateRoutingHealth(ctx.env);
      mockProvider.reset();
      mockProvider.plan = ({ provider }) => provider === "openai" ? mode : "normal";
      const stream = mode === "500" || mode === "dropped";
      const res = await postProtocol(path, { ...input, stream });
      const text = await res.text();
      const providers = mockProvider.calls.map(({ provider }) => provider).join(",");
      if (mode === "422") {
        const error = JSON.parse(text);
        assert(res.status === 422 && providers === "openai" && !text.includes("raw-upstream-secret"), `${path}: client error must not fall back`);
        assert(path === messagesPath ? error.type === "error" && error.error.type === "invalid_request_error"
          : error.error.code === "provider_rejected_request", `${path}: wrong error shape`);
      } else if (mode === "dropped") {
        assert(res.status === 200 && providers === "openai" && namedPackets(text).at(-1)?.type === "error", `${path}: replayed or hid failure after commitment`);
      } else {
        assert(res.status === 200 && providers === (mode === '500' ? 'openai,openai,anthropic' : 'openai,anthropic'), `${path}: did not route to the fallback on ${mode}`);
        if (stream) assert(namedPackets(text).at(-1)?.type === (path === messagesPath ? "message_stop" : "response.completed"), `${path}: fallback stream did not finish`);
      }
      await ctx.flush();
      if (mode === "401") assert(coordinator().snapshot([openaiKey]).accounts[0]?.status === 401, `${path}: missing needs_reauth`);
      if (mode === "content-blocked" || mode === "429") assert(targetHealth()?.status === (mode === "429" ? 429 : 400), `${path}: missing cooldown state`);
    }
  }
});

await scenario("usage: concurrent rows share a deferred D1 write", async () => {
  const db: LocalD1 = ctx.env.DB;
  const prepare = db.prepare;
  let writes = 0;
  db.prepare = function (sql) {
    if (sql.includes("INSERT OR IGNORE INTO usage_logs")) writes++;
    return prepare.call(this, sql);
  };
  const pending: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < 3; i++) enqueueUsageLog(ctx.env.DB, {
      requestId: `usage-batch-${i}`, routerKeyId: "client", accountId: i === 2 ? "removed-account" : OPENAI_ACCOUNT,
      requestedModel: "combo", provider: "openai", upstreamModel: openaiKey[1], httpStatus: 200, errorCode: null,
      streamed: false, latencyMs: 10, promptTokens: 11, completionTokens: 7, cachedTokens: null, costUsdMicros: null,
    }, (task) => pending.push(task));
    assert(writes === 0 && pending.length === 1, "usage must queue one waitUntil without writing inline");
    await Promise.all(pending);
    const rows = usageRows();
    assert(Number(writes) === 1 && rows.length === 3 && rows[2].account_id === null, "one batched write should preserve all usage rows");
  } finally { db.prepare = prepare; }
});

await scenario("redaction: shared redact() masks key-like material everywhere", async () => {
  assert(!redact("Authorization: Bearer abcdef0123456789").includes("abcdef"), "bearer not masked");
  assert(!redact("upstream said sk-proj-abcdefghijklmnop").includes("sk-proj"), "sk- key not masked");
  assert(!redact("https://x.test/?api_key=supersecretvalue&ok=1").includes("supersecret"), "query key not masked");
  assert(redact('{"client_secret":"shhh"}') === '{"client_secret":"[REDACTED]"}', "json secret not masked");
  assert(redact("echo my-custom-vendor-key-12345", ["my-custom-vendor-key-12345"]).includes("[REDACTED]"),
    "exact configured secret not masked");
  assert(redact("ordinary upstream 502 text") === "ordinary upstream 502 text", "plain text should survive");
});

await scenario("admin lockout: 5 bad passwords → 429 even for the correct password", async () => {
  const ip = "198.51.100.7";
  const wrong = `Basic ${btoa("admin:wrong-password")}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await ctx.fetch("/admin/api/config", {
      headers: { Authorization: wrong, "CF-Connecting-IP": ip },
    });
    assert(res.status === 401, `attempt ${attempt + 1}: expected 401, got ${res.status}`);
  }
  const locked = await ctx.fetch("/admin/api/config", {
    headers: { Authorization: basic, "CF-Connecting-IP": ip },
  });
  assert(locked.status === 429, `expected lockout 429, got ${locked.status}`);
  assert(Number(locked.headers.get("Retry-After")) > 0, "expected Retry-After on lockout");
  assert((await locked.json()).error.code === "auth_locked_out", "expected auth_locked_out code");
});

await scenario("per-key rate limit: RATE_LIMIT_RPM=3 → 4th /v1 request is 429", async () => {
  ctx.env.RATE_LIMIT_RPM = "3";
  try {
    for (let i = 0; i < 3; i++) {
      const res = await ctx.fetch("/v1/models", { headers: authHeaders });
      assert(res.status === 200, `request ${i + 1}: expected 200, got ${res.status}`);
    }
    const limited = await ctx.fetch("/v1/models", { headers: authHeaders });
    assert(limited.status === 429, `expected 429, got ${limited.status}`);
    assert((await limited.json()).error.code === "rate_limit_exceeded", "expected rate_limit_exceeded");
    assert(Number(limited.headers.get("Retry-After")) > 0, "expected Retry-After");
  } finally {
    delete ctx.env.RATE_LIMIT_RPM;
  }
});

await scenario("antigravity secret: missing binding fails clearly, no hardcoded fallback", async () => {
  const saved = process.env.ANTIGRAVITY_CLIENT_SECRET;
  delete process.env.ANTIGRAVITY_CLIENT_SECRET;
  try {
    assert(resolveAntigravityClientSecret({ ANTIGRAVITY_CLIENT_SECRET: "  test-secret  " }) === "test-secret",
      "env binding should be used (trimmed)");
    let threw = "";
    try {
      resolveAntigravityClientSecret({});
    } catch (error) {
      threw = String(error);
    }
    assert(threw.includes("ANTIGRAVITY_CLIENT_SECRET"), `expected clear missing-secret error, got: ${threw}`);
    let exchangeError = "";
    try {
      await exchangeAntigravityCode("code", "http://localhost:51121/callback", undefined, {});
    } catch (error) {
      exchangeError = String(error);
    }
    assert(exchangeError.includes("ANTIGRAVITY_CLIENT_SECRET"),
      `expected exchange to fail on missing secret before any fetch, got: ${exchangeError}`);
  } finally {
    if (saved !== undefined) process.env.ANTIGRAVITY_CLIENT_SECRET = saved;
  }
});

await scenario("admin assets: favicon and self-hosted font served under /admin (built dist required)", async () => {
  const unauth = await ctx.fetch("/admin/favicon.svg");
  assert(unauth.status === 401, `favicon without auth should be 401, got ${unauth.status}`);
  const favicon = await ctx.fetch("/admin/favicon.svg", { headers: { Authorization: basic } });
  assert(favicon.status === 200, `favicon expected 200, got ${favicon.status}`);
  assert((await favicon.text()).includes('viewBox="0 0 32 32"'), "favicon should be the supplied routing SVG");
  const fontFile = readdirSync("admin/dist/assets").find((f) => f.endsWith(".woff2"));
  assert(fontFile, "built dist should contain a self-hosted woff2 font");
  const font = await ctx.fetch(`/admin/assets/${fontFile}`, { headers: { Authorization: basic } });
  assert(font.status === 200, `font asset expected 200, got ${font.status}`);
  assert((await font.arrayBuffer()).byteLength > 10_000, "font body should be a real woff2");
  assert((font.headers.get("Content-Security-Policy") ?? "").includes("font-src 'self'"),
    "admin CSP should allow self-hosted fonts");
});

await scenario("usage: 404 unknown model is logged with error_code and null account", async () => {
  const res = await chat("no-such-model");
  assert(res.status === 404, `expected 404, got ${res.status}`);
  await ctx.flush();
  const rows = usageRows();
  const row = rows.find((r) => r.error_code === "model_not_found");
  assert(row && row.http_status === 404 && row.account_id === null, `bad log row ${JSON.stringify(row)}`);
});

// First-load dashboard behaviour: `GET /admin/api/config` must never answer a
// failed or empty stats read with silent zeros. A D1 failure surfaces as
// 503 config_unavailable so the SPA can show an error + retry instead of
// rendering 0 / "No chat requests logged yet". The slow-first-load and
// 429-first-call cases are covered against the same endpoint semantics:
// auth-lockout 429 carries Retry-After (client backoff honours it), and a
// slow D1 read still resolves to real data rather than a partial payload.
await scenario("admin first load: D1 stats failure is 503 config_unavailable, not silent zeros", async () => {
  const savedPrepare = ctx.env.DB.prepare.bind(ctx.env.DB);
  let failStatsOnce = true;
  ctx.env.DB.prepare = ((sql: string, ...rest: unknown[]) => {
    const stmt = savedPrepare(sql, ...rest);
    if (failStatsOnce && /FROM usage_logs/.test(sql)) {
      failStatsOnce = false;
      return {
        ...stmt,
        first: async () => { throw new Error("simulated D1 failure"); },
        all: async () => { throw new Error("simulated D1 failure"); },
      };
    }
    return stmt;
  }) as typeof ctx.env.DB.prepare;
  try {
    const failed = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic } });
    assert(failed.status === 503, `expected 503 on stats failure, got ${failed.status}`);
    const body = await failed.json() as { error?: { code?: string } };
    assert(body.error?.code === "config_unavailable", `expected config_unavailable, got ${JSON.stringify(body)}`);
    const recovered = await ctx.fetch("/admin/api/config", { headers: { Authorization: basic } });
    assert(recovered.status === 200, `expected 200 after recovery, got ${recovered.status}`);
    const cfg = await recovered.json() as { usageSummary?: { totalRequests?: number }; recentLogs?: unknown[] };
    assert(typeof cfg.usageSummary?.totalRequests === "number", "recovered config must carry a numeric usageSummary");
    assert(Array.isArray(cfg.recentLogs), "recovered config must carry recentLogs array");
  } finally {
    ctx.env.DB.prepare = savedPrepare;
  }
});

await scenario("admin first load: 429 lockout carries Retry-After so the client can back off", async () => {
  const ip = "198.51.100.99";
  const wrong = `Basic ${btoa("admin:wrong-password")}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    await ctx.fetch("/admin/api/config", { headers: { Authorization: wrong, "CF-Connecting-IP": ip } });
  }
  const locked = await ctx.fetch("/admin/api/config", {
    headers: { Authorization: basic, "CF-Connecting-IP": ip },
  });
  assert(locked.status === 429, `expected 429 lockout, got ${locked.status}`);
  assert(Number(locked.headers.get("Retry-After")) > 0, "lockout must carry Retry-After for client backoff");
  assert((await locked.json()).error.code === "auth_locked_out", "expected auth_locked_out code");
});

await scenario("large requests: authenticate and check declared size without reading, even while the slot is busy", async () => {
  ctx.env.LARGE_REQ_SLOTS = "1";
  let reads = 0;
  const rejected = (length: number, requestHeaders: Record<string, string> = {}) => {
    const init = { method: "POST", duplex: "half", headers: { ...requestHeaders, "Content-Length": String(length) },
      body: new ReadableStream<Uint8Array>({
        pull(controller) { reads++; controller.error(new Error("Rejection must not read the body")); },
      }, { highWaterMark: 0 }),
    };
    return ctx.fetch("/v1/chat/completions", init);
  };
  const invalid = { Authorization: `Bearer ar_${"02".repeat(32)}` };
  const before = usageCounters();
  assert((await rejected(300_000, invalid)).status === 401, "invalid key must be rejected before admission");
  assert((await rejected(1024 * 1024 + 1)).status === 401, "missing key must win over the size check");
  assert(largeSlotInFlight() === 0 && reads === 0, "unauthenticated requests must neither take slots nor read bodies");
  assert(JSON.stringify(usageCounters()) === JSON.stringify(before), "auth rejection must not enter the limiter");

  const ready = Promise.withResolvers<ReturnType<typeof pausedOpenaiStream>>();
  mockProvider.plan = (call) => {
    const fixture = pausedOpenaiStream(call);
    ready.resolve(fixture);
    return fixture.response;
  };
  const flood = Promise.all(Array.from({ length: 12 }, () => rejected(300_000, invalid)));
  const body = JSON.stringify({ model: "openai-only", stream: true, messages: [{ role: "user", content: "Hello" }] });
  const init = { method: "POST", headers: authHeaders, duplex: "half", body: new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); },
  }) };
  // A POST with no Content-Length still takes a slot, even for a small actual body.
  const admitted = ctx.fetch("/v1/chat/completions", init);
  const fixture = await within(ready.promise, "valid request admitted during unauthenticated flood");
  fixture.sendFirst();
  const response = await within(admitted, "headerless POST response");
  try {
    const oversized = await rejected(1024 * 1024 + 1, authHeaders);
    assert(oversized.status === 413 && (await oversized.json()).error.code === "body_too_large", "oversized declaration must be rejected before slot acquisition");
    assert((await flood).every((res) => res.status === 401), "unauthenticated flood should get 401 even with a full slot");
    assert(response.status === 200 && largeSlotInFlight() === 1, "valid headerless POST should hold the one slot");
    const after = usageCounters();
    assert(after.large_requests === before.large_requests + 1 && after.rejected_busy === before.rejected_busy, "rejected requests must not compete for slots");
    assert(reads === 0 && mockProvider.calls.length === 1, "only the admitted request may read and reach the provider");
  } finally {
    fixture.finish();
    await within(response.text(), "headerless POST cleanup");
  }
});

await scenario("large-request semaphore: 12 concurrent streams admit 2, rest 503 server_busy + Retry-After without upstream calls", async () => {
  ctx.env.LARGE_REQ_SLOTS = "2";
  const before = usageCounters();
  const heapBefore = process.memoryUsage().heapUsed;
  const fixtures: ReturnType<typeof pausedOpenaiStream>[] = [];
  mockProvider.plan = (call) => {
    const fixture = pausedOpenaiStream(call);
    fixtures.push(fixture);
    return fixture.response;
  };
  const bigContent = "x".repeat(300_000);
  const mkLarge = () => ctx.fetch("/v1/chat/completions", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ model: "openai-only", stream: true, messages: [{ role: "user", content: bigContent }] }),
  });
  const responses: Response[] = [];
  const pending: Promise<Response>[] = [];
  for (let i = 0; i < 12; i++) pending.push(mkLarge());
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline && fixtures.length < 2) await new Promise((r) => setTimeout(r, 10));
  for (const fixture of fixtures) fixture.sendFirst();
  const settled = await Promise.allSettled(pending);
  for (const s of settled) if (s.status === "fulfilled") responses.push(s.value);
  const ok = responses.filter((r) => r.status === 200);
  const busy = responses.filter((r) => r.status === 503);
  assert(ok.length === 2, `expected 2 admitted streams, got ${ok.length} (statuses ${responses.map((r) => r.status).join(",")})`);
  assert(busy.length === 10, `expected 10 busy rejections, got ${busy.length}`);
  for (const res of busy) {
    assert(res.headers.get("Retry-After") === "1", "busy response must carry Retry-After: 1");
    const body = await res.json() as { error?: { code?: string } };
    assert(body.error?.code === "server_busy", `expected server_busy code, got ${JSON.stringify(body)}`);
  }
  assert(mockProvider.calls.length === 2, `busy requests must not reach upstream, calls=${mockProvider.calls.length}`);
  const afterCounters = usageCounters();
  assert(afterCounters.rejected_busy === before.rejected_busy + 10, "each busy response must increment the counter");
  assert(afterCounters.sizeBuckets["256KB-1MB"] === (before.sizeBuckets["256KB-1MB"] ?? 0) + 12, "each eligible request must count in its size bucket");
  for (const fixture of fixtures) fixture.finish();
  await Promise.all(ok.map((res) => within(res.text(), "admitted stream completion")));
  mockProvider.plan = null;
  const after = await ctx.fetch("/v1/chat/completions", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ model: "openai-only", stream: true, messages: [{ role: "user", content: bigContent }] }),
  });
  assert(after.status === 200, `slot must be released after stream end, got ${after.status}`);
  await after.text();
  const heapAfter = process.memoryUsage().heapUsed;
  realLog(`  heapUsed before=${(heapBefore / 1048576).toFixed(1)}MB after=${(heapAfter / 1048576).toFixed(1)}MB (rough proxy)`);
});

await scenario("large-request semaphore: slot released on client abort and upstream error; small requests unaffected", async () => {
  ctx.env.LARGE_REQ_SLOTS = "1";
  const bigContent = "y".repeat(300_000);
  const largeBody = JSON.stringify({ model: "openai-only", stream: true, messages: [{ role: "user", content: bigContent }] });
  const readyAbort = Promise.withResolvers<ReturnType<typeof pausedOpenaiStream>>();
  mockProvider.plan = (call) => {
    const fixture = pausedOpenaiStream(call);
    readyAbort.resolve(fixture);
    return fixture.response;
  };
  const aborter = new AbortController();
  const first = ctx.fetch("/v1/chat/completions", { method: "POST", headers: authHeaders, body: largeBody, signal: aborter.signal });
  const fixtureAbort = await within(readyAbort.promise, "abort fixture");
  fixtureAbort.sendFirst();
  const firstRes = await within(first, "first large stream");
  assert(firstRes.status === 200 && largeSlotInFlight() === 1, `expected admitted stream, got ${firstRes.status}`);
  const second = await ctx.fetch("/v1/chat/completions", { method: "POST", headers: authHeaders, body: largeBody });
  assert(second.status === 503, `second large request while slot held should be 503, got ${second.status}`);
  aborter.abort();
  assert(largeSlotInFlight() === 0, "client abort must release the slot immediately");
  await within(fixtureAbort.cancelled, "upstream cancellation on abort");
  const readyError = Promise.withResolvers<ReturnType<typeof pausedOpenaiStream>>();
  mockProvider.plan = (call) => {
    const fixture = pausedOpenaiStream(call);
    readyError.resolve(fixture);
    return fixture.response;
  };
  const retriedPromise = ctx.fetch("/v1/chat/completions", { method: "POST", headers: authHeaders, body: largeBody });
  const fixtureError = await within(readyError.promise, "error fixture");
  fixtureError.sendFirst();
  const retried = await within(retriedPromise, "retry after abort");
  assert(retried.status === 200, `retry after abort should acquire slot, got ${retried.status}`);
  fixtureError.drop();
  await retried.text().catch(() => "");
  mockProvider.plan = null;
  const afterError = await ctx.fetch("/v1/chat/completions", { method: "POST", headers: authHeaders, body: largeBody });
  assert(afterError.status === 200, `slot must be released after upstream error, got ${afterError.status}`);
  await afterError.text();
  const small = await chat("openai-only", { stream: true });
  assert(small.status === 200, `small request must be unaffected, got ${small.status}`);
  await small.text();
});

await scenario("large-request passthrough: openai-only stream forwards bytes without per-chunk re-stringify", async () => {
  ctx.env.LARGE_REQ_SLOTS = "4";
  const frame = `data: ${JSON.stringify({
    id: "chatcmpl_mock", object: "chat.completion.chunk", created: 1, model: "upstream-openai",
    choices: [{ index: 0, delta: { content: "passthrough hi" }, finish_reason: null }],
  })}\n\n`;
  const raw = `${frame}data: ${JSON.stringify({
    id: "chatcmpl_mock", object: "chat.completion.chunk", created: 1, model: "upstream-openai",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`;
  mockProvider.plan = () => new Response(raw, { headers: { "Content-Type": "text/event-stream" } });
  const content = "z".repeat(300_000);
  const res = await ctx.fetch("/v1/chat/completions", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ model: "openai-only", stream: true, messages: [{ role: "user", content }] }),
  });
  assert(res.status === 200, `expected 200, got ${res.status}`);
  const text = await res.text();
  assert(text.includes("passthrough hi"), "passthrough content missing");
  assert(text.endsWith("data: [DONE]\n\n") || text.includes("data: [DONE]"), "passthrough must terminate with [DONE]");
  const parsed = text.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
  assert(parsed[0].choices[0].delta.content === "passthrough hi", "passthrough chunk shape changed");
  assert(parsed[0].model === "openai-only", `model alias must be rewritten, got ${parsed[0].model}`);
});

await scenario("admin provider key rotation clears both local caches and routes with the new key immediately", async () => {
  const rotate = (apiKey: string) => ctx.fetch(`/admin/api/accounts/${OPENAI_ACCOUNT}`, {
    method: "PATCH", headers: { Authorization: basic, Origin: "https://local.test", "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });
  const importKey = crypto.subtle.importKey;
  let decryptImports = 0;
  crypto.subtle.importKey = (...args) => {
    if (args[4].includes("decrypt")) decryptImports++;
    return importKey.apply(crypto.subtle, args);
  };
  try {
    assert((await rotate("fake-rotation-initial")).status === 200, "initial provider key should save");
    assert((await chat("openai-only")).status === 200, "initial credential should route");
    assert(mockProvider.calls.at(-1)?.headers.authorization === "Bearer fake-rotation-initial", "provider should see the initial key");
    assert((await chat("openai-only")).status === 200 && decryptImports === 1, "decrypt cache should be warm");
    const keys = readProviderKeys(ctx.env.PROVIDER_API_KEYS);
    assert(readProviderKeys(ctx.env.PROVIDER_API_KEYS) === keys, "provider config cache should be warm");

    assert((await rotate("fake-rotation-replacement")).status === 200, "replacement provider key should save");
    assert(readProviderKeys(ctx.env.PROVIDER_API_KEYS) !== keys, "rotation must clear the local parsed provider config");
    assert((await chat("openai-only")).status === 200, "replacement credential should route without waiting for expiry");
    assert(Number(decryptImports) === 2, "rotation must clear the local imported decryption key");
    assert(mockProvider.calls.at(-1)?.headers.authorization === "Bearer fake-rotation-replacement", "provider should see the replacement key");
  } finally {
    crypto.subtle.importKey = importKey;
    ctx.sqlite.prepare("DELETE FROM provider_credentials WHERE account_id = ?").run(OPENAI_ACCOUNT);
    invalidateProviderCredentialCaches();
  }
});

const savedHeader = "x-anyrouter-saved-tokens";
const sentTools = () => mockProvider.calls.at(-1)!.body.messages.filter((message: { role: string }) => message.role === "tool");
const savedTokens = (result: Response) => Number(result.headers.get(savedHeader));

await scenario("Token Saver: cleans text, minifies JSON losslessly, preserves opaque results and other roles", async () => {
  const binary = toolList(90) + "\0" + toolList(30);
  const dataUrl = `data:image/png;base64,${encodedToolOutput}`;
  const oversizedLine = "line: " + "very long field ".repeat(500);
  const messages = [
    { role: "system", content: noisyToolOutput }, { role: "user", content: noisyToolOutput },
    { role: "assistant", content: noisyToolOutput },
    ...toolRound("text", noisyToolOutput, prettyToolJson, brokenToolJson, encodedToolOutput, binary, dataUrl, oversizedLine),
  ];
  const res = await chat("openai-only", { messages, stream: true });
  assert(res.status === 200 && savedTokens(res) > 0, "expected savings on a streaming Chat request");
  await res.text();
  const sent = mockProvider.calls.at(-1)!.body.messages;
  assert(sent.slice(0, 3).every((message: { content: string }) => message.content === noisyToolOutput), "non-tool text changed");
  assert(sent[3].tool_calls[0].function.arguments === '{ "command": "show output" }', "tool arguments changed");
  const [clean, json, invalid, raw, control, url, line] = sentTools().map((message: { content: string }) => message.content);
  assert(clean === cleanedToolOutput, "ANSI, progress, blank or repeated lines not cleaned correctly");
  assert(json === '[[{"label":"two  spaces \\" here","n":1e400,"zero":-0}]]', "JSON lexemes changed");
  assert(JSON.parse(json)[0][0].n === Infinity && Object.is(JSON.parse(json)[0][0].zero, -0), "JSON parse equality is required");
  assert(invalid === brokenToolJson, "invalid JSON must be untouched");
  assert(raw === encodedToolOutput && control === binary && url === dataUrl, "encoded or binary-looking output changed");
  assert(line.length <= 2000 && line.includes("chars omitted]"), "long single line must include its marker within the limit");
  await ctx.flush();
  const [row] = usageRows();
  assert(row.saved_tokens === savedTokens(res) && row.saved_tokens === Math.floor(row.saved_chars / 4), "SSE savings not batched with usage");
});

await scenario("Token Saver: head/tail caps two assistant/tool rounds before the context guard; errors preserve stacks", async () => {
  const listing = toolList(650);
  const messages = [
    ...toolRound("old", listing, toolStack), ...toolRound("previous", listing), ...toolRound("recent", listing, listing),
  ].map((message) => message.role === "tool" && message.tool_call_id === "old-1" ? { ...message, is_error: true } : message);
  mockProvider.catalogs.set("openai", { data: [{ id: openaiKey[1], context_length: 16_500 }] });
  await (await ctx.fetch("/v1/models", { headers: authHeaders })).text();
  mockProvider.reset();
  const request = { messages, max_tokens: 128 };
  const res = await chat("openai-only", request);
  assert(res.status === 200, "shortened input should fit the 16.5k-token context");
  await res.text();
  const [old, error, ...recent] = sentTools();
  assert(old.content.length <= 2048 && old.content.startsWith("entry 0000") && old.content.endsWith("src/module-649/feature.ts"), "old output must retain head/tail within 2 KiB");
  const match = /\[anyrouter: (\d+) lines omitted\]/.exec(old.content);
  assert(match && Number(match[1]) === 650 - old.content.split("\n").length + 1, "marker must give the real omitted-line count");
  assert(recent.length === 3 && recent.every(({ content }: { content: string }) => content.length > 15_500 && content.length <= 16_384), "parallel results must share one recent turn");
  assert(error.content === toolStack && !("is_error" in error), "keep the old stack intact without leaking internal metadata upstream");
  const calls = mockProvider.calls.length;
  const optOut = await chat("openai-only", request, { headers: { ...authHeaders, "x-anyrouter-no-compress": "1" } });
  assert(optOut.status === 400 && optOut.headers.get(savedHeader) === "0" && mockProvider.calls.length === calls, "opt-out must keep the raw context length");
});

await scenario("Token Saver: native and translated Messages plus Responses use the canonical result", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: encodedToolOutput } };
  const blocks = [
    { type: "tool_result", tool_use_id: "lookup", content: [{ type: "text", text: noisyToolOutput }] },
    { type: "tool_result", tool_use_id: "error", is_error: true, content: toolStack },
    { type: "tool_result", tool_use_id: "image", content: [{ type: "text", text: noisyToolOutput }, image] },
  ];
  const history = [
    ...userTurn,
    { role: "assistant", content: blocks.map(({ tool_use_id: id }) => ({ type: "tool_use", id, name: "shell", input: { detail: "  keep  " } })) },
    { role: "user", content: blocks },
  ];
  for (const [model, native] of [["claude-only", true], ["openai-only", false]] as const) {
    const res = await postProtocol(messagesPath, { model, max_tokens: 128, messages: history });
    assert(res.status === 200 && savedTokens(res) === Math.floor((noisyToolOutput.length - cleanedToolOutput.length) / 4), "Messages should count the shortening once");
    await res.text();
    const messages = mockProvider.calls.at(-1)!.body.messages;
    if (native) {
      const [plain, error, mixed] = messages.at(-1).content;
      assert(plain.content[0].text === cleanedToolOutput && error.is_error === true && error.content === toolStack, "native body missed compacted text or error flag");
      assert(mixed.content[0].text === noisyToolOutput && mixed.content[1].source.data === encodedToolOutput, "native mixed media must be untouched");
      assert(messages[1].content[0].input.detail === "  keep  ", "native tool_use arguments changed");
    } else {
      const [plain, error, mixed] = sentTools();
      assert(plain.content === cleanedToolOutput && error.content === `Tool error: ${toolStack}`, "translated tool content incorrect");
      assert(mixed.content === noisyToolOutput && messages.at(-1).content[0].image_url.url.endsWith(encodedToolOutput), "translated image changed");
    }
  }
  const res = await postProtocol(responsesPath, { model: "openai-only", input: [
    { role: "user", content: "hello" }, { type: "function_call", name: "shell", call_id: "result", arguments: "{}" },
    { type: "function_call_output", call_id: "result", output: [{ type: "input_text", text: noisyToolOutput }] },
  ] });
  assert(res.status === 200 && savedTokens(res) > 0 && sentTools()[0].content === cleanedToolOutput, "Responses function output was not compressed");
  await res.text();
});

await scenario("Token Saver: admin settings and opt-out, CORS, and daily/all-time usage totals", async () => {
  const settingsPath = "/admin/api/settings/token-saver";
  const adminHeaders = { Authorization: basic, Origin: "https://local.test", "Content-Type": "application/json" };
  const save = (settings: object) => ctx.fetch(settingsPath, { method: "PUT", headers: adminHeaders, body: JSON.stringify(settings) });
  const config = () => ctx.fetch("/admin/api/config", { headers: adminHeaders }).then((res) => res.json() as Promise<AdminConfig>);
  const base = DEFAULT_TOKEN_SAVER_SETTINGS;
  const listing = toolList(600);
  const request = { messages: toolRound("config", listing, noisyToolOutput) };
  try {
    const bad = await save({ ...base, recentCap: 511 });
    assert(bad.status === 400, "numeric ranges must be enforced by the API");
    const disabled = await save({ ...base, enabled: false });
    assert(disabled.status === 200 && (await disabled.json()).enabled === false, "failed to disable Token Saver");
    const raw = await chat("openai-only", request);
    assert(raw.headers.get(savedHeader) === "0" && sentTools()[0].content === listing, "global disable did not take effect");
    await raw.text();
    const settings = { ...base, minSize: 4096, recentCap: 4096 };
    assert((await save(settings)).status === 200, "failed to change the cap and threshold");
    const res = await chat("openai-only", request, { headers: { ...authHeaders, Origin: "https://browser.test" } });
    const estimate = savedTokens(res);
    assert(res.status === 200 && estimate > 0 && res.headers.get("Access-Control-Expose-Headers")?.includes(savedHeader), "saved header must be exposed to browsers");
    assert(sentTools()[0].content.length <= 4096 && sentTools()[1].content === noisyToolOutput, "configured cap or threshold ignored");
    await res.text();
    const optOut = await chat("openai-only", request, { headers: { ...authHeaders, "x-anyrouter-no-compress": "1" } });
    assert(optOut.headers.get(savedHeader) === "0" && sentTools()[0].content === listing, "opt-out did not apply");
    await optOut.text();
    await ctx.flush();
    ctx.sqlite.prepare("UPDATE usage_logs SET saved_tokens = 5, saved_chars = 20, created_at = unixepoch('now','start of day') - 1 WHERE request_id = ?")
      .run(raw.headers.get("x-request-id"));
    const adminConfig = await config();
    assert(adminConfig.tokenSaver.recentCap === 4096 && adminConfig.tokenSaver.enabled, "settings not reflected in aggregate config");
    assert(adminConfig.usageSummary.savedTokensToday === estimate && adminConfig.usageSummary.savedTokensTotal === estimate + 5, "today/total savings aggregates incorrect");
  } finally {
    await save(base);
  }
});

await scenario("Token Saver: a thrown compression rule fails open per result without logging its content", async () => {
  const parse = JSON.parse;
  const value = `{"not-for-logs": ${" ".repeat(2300)} true}`;
  JSON.parse = function (text, ...args) {
    if (text === value) throw new Error(value);
    return parse(text, ...args);
  };
  try {
    const res = await chat("openai-only", { messages: toolRound("throws", value, noisyToolOutput) });
    assert(res.status === 200, "compression exception blocked routing");
    await res.text();
    const [unchanged, shortened] = sentTools();
    assert(unchanged.content === value && shortened.content === cleanedToolOutput, "fail-open must be isolated to the affected result");
    await ctx.flush();
    assert(usageRows()[0].compression_failures === 1, "failed rule wasn't counted in usage");
    assert(captured.some((line) => line.includes('"failures":1')) && !captured.some((line) => line.includes("not-for-logs")), "failure log leaked tool output or lacked its count");
  } finally {
    JSON.parse = parse;
  }
});

await scenario("Token Saver: sample coding-agent transcript savings", async () => {
  const outputs = codingTranscript();
  const res = await chat("openai-only", { messages: outputs.flatMap((text, i) => toolRound(`command-${i}`, text)) });
  assert(res.status === 200, "sample transcript did not reach upstream");
  await res.text();
  const forwarded = sentTools();
  assert(forwarded[0].content === outputs[0], "large git diff was truncated or otherwise rewritten");
  const before = outputs.reduce((sum, text) => sum + text.length, 0);
  const after = forwarded.reduce((sum: number, { content }: { content: string }) => sum + content.length, 0);
  assert(savedTokens(res) === Math.floor((before - after) / 4) && before - after > 0, "sample savings must agree with actual upstream payload");
  realLog(`  Token Saver sample (git diff, grep, ls, npm install): ${before} → ${after} chars (${before - after} saved; ~${savedTokens(res)} tokens)`);
});

await scenario("gemini: generateContent, alt=sse streaming, and countTokens ride the shared router", async () => {
  const res = await postProtocol("/v1beta/models/openai-only:generateContent", {
    contents: [{ role: "user", parts: [{ text: "Hello" }] }],
    generationConfig: { maxOutputTokens: 64 },
  });
  const body = await res.json();
  assert(res.status === 200, `gemini generateContent: expected 200, got ${res.status} ${JSON.stringify(body)}`);
  assert(body.candidates?.[0]?.content?.parts?.[0]?.text === "mock hello", "gemini completion text mismatch");
  assert(body.candidates?.[0]?.finishReason === "STOP", "gemini finishReason mismatch");
  assert(body.usageMetadata?.totalTokenCount === 18, "gemini usageMetadata mismatch");
  assert(body.modelVersion === "openai-only", "gemini modelVersion must be the client alias");

  const count = await postProtocol("/v1beta/models/openai-only:countTokens", {
    contents: [{ parts: [{ text: "hello world" }] }],
  });
  const countBody = await count.json();
  assert(count.status === 200 && countBody.totalTokens === 3, `countTokens estimate mismatch: ${JSON.stringify(countBody)}`);

  const streamed = await postProtocol("/v1/models/openai-only:streamGenerateContent?alt=sse", {
    contents: [{ parts: [{ text: "Hello" }] }],
  });
  assert(streamed.status === 200, `gemini stream: expected 200, got ${streamed.status}`);
  const frames = (await streamed.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  const text = frames.flatMap((f) => f.candidates?.[0]?.content?.parts ?? []).filter((p) => p.text).map((p) => p.text).join("");
  assert(text === "mock hello", `gemini stream text mismatch: ${text}`);
  assert(frames.at(-1)?.candidates?.[0]?.finishReason === "STOP", "gemini stream final frame must carry finishReason");
  assert(frames.at(-1)?.usageMetadata?.totalTokenCount === 18, "gemini stream final frame must carry usageMetadata");

  const noAlt = await postProtocol("/v1/models/openai-only:streamGenerateContent", { contents: [{ parts: [{ text: "hi" }] }] });
  assert(noAlt.status === 400, "streamGenerateContent without alt=sse must be rejected");
  await noAlt.text();
});

await scenario("router key scope: allowed_models gates chat, models list, and passthrough; unset means unrestricted", async () => {
  const scopedToken = `ar_${"02".repeat(32)}`;
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scopedToken)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  ctx.sqlite.prepare("INSERT INTO router_keys (id, label, key_hash, allowed_models) VALUES ('scoped', 'scoped', ?, '[\"openai-only\"]')")
    .run(hash);
  const scopedHeaders = { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" };
  try {
    const allowed = await postProtocol("/v1/chat/completions", { model: "openai-only", messages: [{ role: "user", content: "Hello" }] }, scopedHeaders);
    assert(allowed.status === 200, `scoped key must reach allowed model, got ${allowed.status}`);
    await allowed.text();

    const denied = await postProtocol("/v1/chat/completions", { model: "combo", messages: [{ role: "user", content: "Hello" }] }, scopedHeaders);
    const deniedBody = await denied.json();
    assert(denied.status === 404 && deniedBody.error?.code === "model_not_found", `scoped-out model must 404 as unknown, got ${denied.status} ${JSON.stringify(deniedBody)}`);

    const modelsRes = await ctx.fetch("/v1/models", { headers: scopedHeaders });
    const modelsBody = await modelsRes.json();
    const ids = (modelsBody.data ?? []).map((m: { id: string }) => m.id);
    assert(ids.length === 1 && ids[0] === "openai-only", `models list must be scope-filtered: ${ids.join(",")}`);

    const deniedPassthrough = await postProtocol("/v1/embeddings", { model: "combo", input: "hi" }, scopedHeaders);
    assert(deniedPassthrough.status === 404, "scoped passthrough must 404");
    await deniedPassthrough.text();
  } finally {
    ctx.sqlite.prepare("DELETE FROM router_keys WHERE id = 'scoped'").run();
  }
});

await scenario("passthrough: embeddings and image generations relay upstream model, status, and body", async () => {
  const before = mockProvider.calls.length;
  const emb = await postProtocol("/v1/embeddings", { model: "openai-only", input: "hello" });
  assert(emb.status === 200, `embeddings: expected 200, got ${emb.status}`);
  await emb.text();
  const embCall = mockProvider.calls.slice(before).find((c) => c.url.includes("/embeddings"));
  assert(embCall?.url.endsWith("api.openai.com/v1/embeddings"), `embeddings must hit the OpenAI embeddings path: ${embCall?.url}`);
  assert(embCall.body.model === "upstream-openai", "embeddings must substitute the upstream model");

  const img = await postProtocol("/v1/images/generations", { model: "openai-only", prompt: "a cat" });
  assert(img.status === 200, `images: expected 200, got ${img.status}`);
  await img.text();
  const imgCall = mockProvider.calls.slice(before).find((c) => c.url.includes("/images/generations"));
  assert(imgCall?.body.model === "upstream-openai" && imgCall.body.prompt === "a cat", "images must substitute model and keep the client body");
});

await scenario("models: OpenRouter-shaped enrichment from catalog metadata", async () => {
  mockProvider.catalogs.set("openai", { data: [{
    id: openaiKey[1], name: "OpenAI: Upstream OpenAI", description: "Seeded upstream model", context_length: 128000,
    pricing: { prompt: "0.00000015", completion: "0.0000006" },
    supported_parameters: ["tools", "temperature", "max_tokens"],
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    top_provider: { max_completion_tokens: 16384 },
  }] });
  const res = await ctx.fetch("/v1/models", { headers: authHeaders });
  assert(res.status === 200, "models list failed");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = await res.json() as any;
  const byId = new Map(body.data.map((m: { id: string }) => [m.id, m]));
  const combo = byId.get("openai-only") as Record<string, any> | undefined;
  assert(combo?.name === "OpenAI: Upstream OpenAI", `combo name enrichment missing: ${JSON.stringify(combo)}`);
  assert(combo?.context_length === 128000, "combo context_length missing");
  assert(combo?.pricing?.prompt === "0.00000015" && combo?.pricing?.completion === "0.0000006", `combo pricing mismatch: ${JSON.stringify(combo?.pricing)}`);
  assert(combo?.architecture?.input_modalities?.includes("image"), "combo architecture must carry the image modality");
  assert(combo?.supported_parameters?.includes("tools"), "combo supported_parameters must pass through");
  assert(combo?.top_provider?.max_completion_tokens === 16384, "combo top_provider missing");
  const discovered = byId.get(`openai/${openaiKey[1]}`) as Record<string, any> | undefined;
  assert(discovered?.context_length === 128000, "discovered built-in models must carry context_length too");
});

await scenario("admin keys: PATCH scope updates enforcement live; invalid body rejected", async () => {
  const adminH = { Authorization: basic, Origin: "https://local.test", "Content-Type": "application/json" };
  const statusOf = async (p: Promise<Response>) => { const r = await p; await r.text(); return r.status; };
  const created = await ctx.fetch("/admin/api/keys", {
    method: "POST", headers: adminH, body: JSON.stringify({ label: "scope-patch", allowedModels: ["openai-only"] }),
  });
  assert(created.status === 201, `key create failed: ${created.status}`);
  const { key, secret } = await created.json();
  const scoped = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
  const chatWith = (model: string) => statusOf(postProtocol("/v1/chat/completions", { model, messages: [{ role: "user", content: "Hello" }] }, scoped));
  try {
    assert(await chatWith("openai-only") === 200, "created scope must allow openai-only");
    assert(await chatWith("combo") === 404, "created scope must deny combo");
    const patch = (patchBody: object) => ctx.fetch(`/admin/api/keys/${key.id}`, { method: "PATCH", headers: adminH, body: JSON.stringify(patchBody) });
    assert((await patch({ allowedModels: "openai-only" })).status === 400, "non-array scope must be rejected");
    const widened = await patch({ allowedModels: ["combo"] });
    assert(widened.status === 200, `scope patch failed: ${widened.status}`);
    const widenedBody = await widened.json();
    assert(JSON.stringify(widenedBody.key?.allowedModels) === '["combo"]', "patched scope must round-trip in response");
    assert(await chatWith("combo") === 200, "patched scope must allow combo");
    assert(await chatWith("openai-only") === 404, "patched scope must now deny openai-only");
    assert((await patch({ allowedModels: null })).status === 200, "clearing scope must succeed");
    assert(await chatWith("openai-only") === 200, "cleared scope must allow everything again");
  } finally {
    await ctx.fetch(`/admin/api/keys/${key.id}`, { method: "DELETE", headers: adminH });
  }
});

await scenario("admin keys: permanent delete requires prior revoke; clear-revoked removes revoked history", async () => {
  const adminH = { Authorization: basic, Origin: "https://local.test", "Content-Type": "application/json" };
  const createLabel = async (label: string) => {
    const r = await ctx.fetch("/admin/api/keys", { method: "POST", headers: adminH, body: JSON.stringify({ label }) });
    assert(r.status === 201, `key create failed: ${r.status}`);
    return (await r.json()).key;
  };
  const active = await createLabel("perm-active");
  const gone = await createLabel("perm-gone");
  const cleared = await createLabel("perm-cleared");
  try {
    const permanent = (id: string) => ctx.fetch(`/admin/api/keys/${id}?permanent=true`, { method: "DELETE", headers: adminH });
    assert((await permanent(active.id)).status === 409, "active key must refuse permanent delete (409)");
    const revoke = (id: string) => ctx.fetch(`/admin/api/keys/${id}`, { method: "DELETE", headers: adminH });
    assert((await revoke(gone.id)).status === 204, "revoke gone failed");
    assert((await revoke(cleared.id)).status === 204, "revoke cleared failed");
    assert((await permanent(gone.id)).status === 204, "revoked key must permanently delete");
    assert((await permanent(gone.id)).status === 404, "second permanent delete must be 404");
    const clearRes = await ctx.fetch("/admin/api/keys/clear-revoked", { method: "POST", headers: adminH, body: JSON.stringify({}) });
    assert(clearRes.status === 200, `clear-revoked failed: ${clearRes.status}`);
    const clearBody = await clearRes.json();
    assert(clearBody.deleted >= 1, `clear-revoked must delete at least the seeded revoked key, got ${clearBody.deleted}`);
    const remaining = ctx.sqlite.prepare("SELECT id FROM router_keys").all() as Array<{ id: string }>;
    assert(!remaining.some((r) => r.id === cleared.id), "cleared key must be gone from router_keys");
    assert(remaining.some((r) => r.id === active.id), "active key must survive clear-revoked");
    assert((await permanent(active.id)).status === 409, "active key must still refuse permanent delete after clear");
  } finally {
    await ctx.fetch(`/admin/api/keys/${active.id}`, { method: "DELETE", headers: adminH });
    await ctx.fetch(`/admin/api/keys/${active.id}?permanent=true`, { method: "DELETE", headers: adminH });
  }
});

await scenario("proxy: stored per-account proxy dial failure falls back to direct; corrupt value ignored", async () => {
  const envelope = await encryptCredential(ctx.env.ADMIN_CREDENTIALS_KEY, `${OPENAI_ACCOUNT}:proxy`, "http://127.0.0.1:1");
  ctx.sqlite.prepare("UPDATE provider_accounts SET proxy_url = ? WHERE id = ?").run(JSON.stringify(envelope), OPENAI_ACCOUNT);
  try {
    const res = await chat("openai-only");
    assert(res.status === 200, `unreachable stored proxy must fall back to direct fetch, got ${res.status}`);
    await res.text();
    assert(captured.some((l) => l.includes("proxy_dial_failed_fallback_direct")), "dial fallback must be logged");
    captured.length = 0;
    ctx.sqlite.prepare("UPDATE provider_accounts SET proxy_url = 'not-json' WHERE id = ?").run(OPENAI_ACCOUNT);
    const res2 = await chat("openai-only");
    assert(res2.status === 200, "corrupt stored proxy must be ignored");
    await res2.text();
    assert(captured.some((l) => l.includes("account_proxy_unavailable")), "corrupt proxy must log unavailable");
  } finally {
    ctx.sqlite.prepare("UPDATE provider_accounts SET proxy_url = NULL WHERE id = ?").run(OPENAI_ACCOUNT);
  }
});

const failed = results.filter((r) => !r.ok);
realLog(`\n${results.length - failed.length}/${results.length} scenarios passed`);
if (failed.length) {
  realLog(`Failures: ${failed.map((f) => f.name).join("; ")}`);
  process.exitCode = 1;
}
