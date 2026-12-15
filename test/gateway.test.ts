import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import type { D1Migration } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTING_OBJECT, type RoutingKey } from "../src/account-cooldown";
import { app } from "../src/index";
import { largeSlotInFlight } from "../src/large-request";
import { cleanedToolOutput, noisyToolOutput, toolRound, toolStack } from "./token-saver-fixtures";

const testEnv = env as Cloudflare.Env & { TEST_MIGRATIONS: D1Migration[] };

const token = `ar_${"01".repeat(32)}`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const messages = [{ role: "user", content: "Hello" }];
const openaiUrl = "https://api.openai.com/v1/chat/completions";
const anthropicUrl = "https://api.anthropic.com/v1/messages";
// Mock implementations create response bodies inside the actual Worker request context.
const upstream = vi.fn<typeof fetch>();
let openaiId: string;
let anthropicId: string;

const coordinator = () => env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT);
const openaiKey = (): RoutingKey => [openaiId, "upstream-openai"];
async function health(key: RoutingKey) {
  return (await coordinator().snapshot([key])).targets[0];
}

function chat(model: string, params: object = {}, requestHeaders: HeadersInit = headers) {
  return exports.default.fetch("https://router.test/v1/chat/completions", {
    method: "POST", headers: requestHeaders, body: JSON.stringify({ model, messages, ...params }),
  });
}

function requestBody(index: number) {
  const body = upstream.mock.calls[index]?.[1]?.body;
  if (typeof body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(body);
}

function openaiCompletion() {
  return Response.json({
    id: "chatcmpl_test", model: "upstream-openai", object: "chat.completion", created: 1,
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  });
}

function claudeCompletion(overrides: object = {}) {
  return Response.json({
    type: "message", id: "msg_test", model: "upstream-claude", content: [{ type: "text", text: "bonjour" }],
    stop_reason: "end_turn", usage: { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 5 },
    ...overrides,
  });
}

function sse(...frames: string[]) {
  return new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
}

function claudeFrame(type: string, data: object = {}) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
}

function openaiFrame(delta: object, reason: string | null = null) {
  return `data: ${JSON.stringify({
    object: "chat.completion.chunk", id: "chatcmpl_test", created: 1, model: "upstream-openai",
    choices: [{ index: 0, delta, finish_reason: reason }],
  })}\n\n`;
}

function packets(text: string) {
  return text.trimEnd().split("\n\n").map((line) => {
    const data = line.replace(/^data: /, "");
    return data === "[DONE]" ? data : JSON.parse(data);
  });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  upstream.mockReset().mockRejectedValue(new Error("Unexpected outbound fetch"));
  vi.stubGlobal("fetch", upstream);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  openaiId = crypto.randomUUID();
  anthropicId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM provider_models"),
    env.DB.prepare('DELETE FROM model_pricing'),
    env.DB.prepare("DELETE FROM models"),
    env.DB.prepare("DELETE FROM provider_accounts"),
    env.DB.prepare("DELETE FROM router_keys"),
    env.DB.prepare("INSERT INTO router_keys (id, label, key_hash) VALUES ('client', 'test client', ?)").bind(hash),
    env.DB.prepare(`INSERT INTO provider_accounts (id, provider, secret_ref) VALUES
      (?, 'openai', 'test-openai'), (?, 'anthropic', 'test-anthropic')`).bind(openaiId, anthropicId),
    env.DB.prepare("INSERT INTO models (id, enabled) VALUES ('combo', 1), ('openai-only', 1), ('claude-only', 1), ('disabled', 0), ('empty', 1)"),
    env.DB.prepare(`INSERT INTO model_routes (model_id, priority, account_id, upstream_model) VALUES
      ('combo', 1, ?, 'upstream-openai'), ('combo', 2, ?, 'upstream-claude'),
      ('openai-only', 1, ?, 'upstream-openai'), ('claude-only', 1, ?, 'upstream-claude'),
      ('disabled', 1, ?, 'upstream-openai')`).bind(openaiId, anthropicId, openaiId, anthropicId, openaiId),
  ]);
});

it('warns or blocks only after recorded usage reaches a key budget', async () => {
  await env.DB.prepare(`INSERT INTO usage_logs(request_id,router_key_id,requested_model,http_status,streamed,latency_ms,cost_usd)
    VALUES ('budget-test','client','openai-only',200,0,0,0.5)`).run();
  await env.DB.prepare(`UPDATE router_keys SET daily_usd=0.5 WHERE id='client'`).run();
  upstream.mockImplementationOnce(async () => openaiCompletion());
  const warning = await chat('openai-only');
  expect(warning.status).toBe(200);
  expect(warning.headers.get('X-AnyRouter-Budget')).toBe('exceeded');
  await env.DB.prepare(`UPDATE router_keys SET daily_usd=NULL,monthly_usd=0.3,budget_action='block' WHERE id='client'`).run();
  expect((await chat('openai-only')).status).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('prices OpenAI usage internally, hides unsolicited usage and freezes the snapshot', async () => {
  await env.DB.prepare(`INSERT INTO model_pricing(model_id,source,input_per_m,output_per_m,cache_read_per_m)
    VALUES('upstream-openai','litellm',2,5,0.5)`).run();
  upstream.mockImplementationOnce(async () => sse(openaiFrame({ content: 'Hello' }), openaiFrame({}, 'stop'),
    `data: ${JSON.stringify({object:'chat.completion.chunk', id:'chatcmpl_test', choices:[],
      usage:{prompt_tokens:20,completion_tokens:4,prompt_tokens_details:{cached_tokens:10},cost:50,buyer_cost_micro:0}})}\n\n`, 'data: [DONE]\n\n'));
  const ctx = createExecutionContext();
  const response = await app.request('/v1/chat/completions', { method:'POST', headers,
    body: JSON.stringify({ model:'openai-only', messages, stream:true }) }, env, ctx);
  expect(await response.text()).not.toContain('usage');
  expect(requestBody(0).stream_options.include_usage).toBe(true);
  await waitOnExecutionContext(ctx);
  await env.DB.prepare('UPDATE model_pricing SET input_per_m=15').run();
  expect(await env.DB.prepare(`SELECT cost_usd,estimated,token_name,json_extract(price_snapshot,'$.input_per_m') AS rate
    FROM usage_logs WHERE id=?`).bind(response.headers.get('x-request-id')).first()).toEqual({
    cost_usd:45e-6, estimated:0, token_name:'test client', rate:2,
  });
});

it.each([false,true])('logs locally priced Anthropic cache reads and writes (stream=%s)', async stream => {
  await env.DB.prepare(`INSERT INTO model_pricing(model_id,source,input_per_m,output_per_m,cache_read_per_m,cache_write_per_m)
    VALUES('upstream-claude','manual',2,8,0.5,3)`).run();
  upstream.mockImplementationOnce(async () => stream ? sse(
    claudeFrame('message_start',{message:{id:'msg_test',usage:{input_tokens:4, cache_creation_input_tokens:2, cache_read_input_tokens:3}}}),
    claudeFrame('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:5}}),claudeFrame('message_stop')) : claudeCompletion());
  const ctx = createExecutionContext();
  const response = await app.request('/v1/chat/completions', {method:'POST',headers,
    body:JSON.stringify({model:'claude-only',messages,stream})}, env, ctx);
  await response.text();
  await waitOnExecutionContext(ctx);
  expect(await env.DB.prepare(`SELECT cost_usd,estimated,input_tokens,output_tokens,cached_tokens,cache_write_tokens
    FROM usage_logs WHERE id=?`).bind(response.headers.get('x-request-id')).first()).toEqual({
    cost_usd:55.5e-6, estimated:0, input_tokens:7, output_tokens:5, cached_tokens:3, cache_write_tokens:2,
  });
});

it('reads native Anthropic stream usage while preserving wire bytes', async () => {
  const wire = claudeFrame('message_start',{message:{id:'msg_native',usage:{input_tokens:100,cache_read_input_tokens:24}}})
    + claudeFrame('content_block_delta',{delta:{type:'text_delta',text:'Hello π'}})
    + claudeFrame('message_delta',{usage:{output_tokens:7}}) + claudeFrame('message_stop');
  upstream.mockImplementationOnce(async () => sse(wire));
  const ctx = createExecutionContext();
  const response = await app.request('/v1/messages', {method:'POST',headers,
    body:JSON.stringify({model:'claude-only',messages,max_tokens:32,stream:true})}, env, ctx);
  expect(await response.text()).toBe(wire);
  await waitOnExecutionContext(ctx);
  expect(await env.DB.prepare('SELECT estimated,input_tokens,output_tokens,cached_tokens FROM usage_logs WHERE id=?')
    .bind(response.headers.get('x-request-id')).first()).toEqual({estimated:0,input_tokens:124,output_tokens:7,cached_tokens:24});
});

it.each([false,true])('estimates usage for unknown models without assigning a price (stream=%s)', async stream => {
  upstream.mockImplementationOnce(async () => stream ? sse(openaiFrame({content:'hell'}),openaiFrame({content:'o'},'stop'),'data: [DONE]\n\n') : openaiCompletion());
  const ctx = createExecutionContext();
  const response = await app.request('/v1/chat/completions', {method:'POST',headers,
    body:JSON.stringify({model:'openai-only',messages,stream})}, env, ctx);
  await response.text();
  await waitOnExecutionContext(ctx);
  expect(await env.DB.prepare('SELECT cost_usd,estimated,input_tokens,output_tokens FROM usage_logs WHERE id=?')
    .bind(response.headers.get('x-request-id')).first()).toEqual({cost_usd:null,estimated:1,input_tokens:2,output_tokens:2});
});

afterEach(() => vi.unstubAllGlobals());

describe("gateway", () => {
  async function loggedAttempts(result: Response) {
    return vi.waitFor(async()=>{
      const raw=await env.DB.prepare('SELECT attempts FROM usage_logs WHERE request_id=?').bind(result.headers.get('x-request-id')).first<string>('attempts');
      expect(raw).toBeTruthy();
      return JSON.parse(raw!);
    });
  }

  it('retries malformed SSE before output and records both attempts',async()=>{
    upstream.mockImplementationOnce(async()=>sse('data: {\n\n')).mockImplementationOnce(async()=>sse(
      claudeFrame('message_start',{message:{id:'msg_ok',usage:{input_tokens:2,output_tokens:0}}}),
      claudeFrame('content_block_delta',{index:0,delta:{type:'text_delta',text:'recovered'}}),claudeFrame('message_stop')));
    const response=await chat('combo',{stream:true});
    const text=await response.text();
    expect(text).toContain('recovered');
    expect(text).not.toContain('stream_incomplete');
    expect(await loggedAttempts(response)).toMatchObject([
      {accountId:openaiId,status:502,stream:{bytesStreamed:0,subtype:'invalid_json_frame'}},
      {accountId:anthropicId,status:200},
    ]);
  });

  it.each([413,422])('avoids replaying a rejected stream (%i)',async status=>{
    upstream.mockImplementation(async()=>Response.json({error:{message:'Invalid parameter'}},{status}));
    const response=await chat('combo',{stream:true});
    expect(response.status).toBe(status);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('removes stream options once on 400 and preserves tool definitions and limits',async()=>{
    upstream.mockImplementation(async()=>Response.json({error:{message:'Invalid parameter'}},{status:400}));
    const response=await chat('combo',{stream:true,temperature:0,max_completion_tokens:120,tools:[{type:'function',function:{name:'lookup'}}]});
    expect(response.status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(requestBody(1)).toMatchObject({stream:true,tools:[{function:{name:'lookup'}}],max_completion_tokens:120});
    expect(requestBody(1)).not.toHaveProperty('stream_options');
    expect(await loggedAttempts(response)).toMatchObject([{status:400,upstreamError:'Invalid parameter'},
      {status:400,strippedParameters:['temperature','stream_options']}]);
  });

  it('counts a relay outage once, stays closed and retries before falling back to a streaming provider',async()=>{
    const unavailable = async () => new Response('No available channel for model', {status:404});
    upstream.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable).mockImplementationOnce(async()=>sse(
      claudeFrame('message_start',{message:{id:'msg_ok',usage:{input_tokens:2,output_tokens:0}}}),
      claudeFrame('content_block_delta',{index:0,delta:{type:'text_delta',text:'recovered'}}),claudeFrame('message_stop')));
    const response=await chat('combo',{stream:true});
    expect(await response.text()).toContain('recovered');
    expect(upstream.mock.calls.map(([url])=>url)).toEqual([openaiUrl,openaiUrl,anthropicUrl]);
    expect(await loggedAttempts(response)).toMatchObject([{status:404},{status:404},{status:200}]);
    expect(await health(openaiKey())).toMatchObject({state:'closed',consecutive_failures:1,open_until:0});
  });

  it('distinguishes missing and non-SSE bodies before any output',async()=>{
    upstream.mockImplementationOnce(async()=>new Response(null)).mockImplementationOnce(async()=>Response.json({}));
    const response=await chat('combo',{stream:true});
    await response.text();
    expect(await loggedAttempts(response)).toMatchObject([{stream:{subtype:'empty_body'}},{stream:{subtype:'unexpected_content_type'}}]);
  });

  it('caps uncommitted stream attempts at two even with another eligible target',async()=>{
    await env.DB.prepare(`INSERT INTO model_routes(model_id,priority,account_id,upstream_model) VALUES('combo',3,?,'another')`).bind(openaiId).run();
    upstream.mockImplementation(async()=>sse('data: [DONE]\n\n'));
    const response=await chat('combo',{stream:true});
    await response.text();
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await loggedAttempts(response)).toHaveLength(2);
  });

  it('keeps a lone incomplete stream target degraded without retrying or opening',async()=>{
    upstream.mockImplementation(async()=>sse('data: [DONE]\n\n'));
    for (let n=0;n<7;n++) {
      const response=await chat('openai-only',{stream:true});
      expect(await response.text()).toContain('stream_incomplete');
      expect(await loggedAttempts(response)).toHaveLength(1);
    }
    expect(upstream).toHaveBeenCalledTimes(7);
    expect((await health(openaiKey()))?.state).toBe('closed');
    expect((await coordinator().describeAccounts([openaiId]))[0]?.open_until).toBe(0);
  });

  it.each(['missing_finish_reason','missing_done'])('synthesizes only a missing chat terminator: %s',async warning=>{
    upstream.mockImplementationOnce(async()=>sse(openaiFrame({content:'complete'}),warning==='missing_done'?openaiFrame({},'stop'):'data: [DONE]\n\n'));
    const response=await chat('combo',{stream:true});
    const frames=packets(await response.text());
    expect(frames.at(-2).choices[0].finish_reason).toBe('stop');
    expect(frames.at(-1)).toBe('[DONE]');
    expect(await loggedAttempts(response)).toMatchObject([{status:200,stream:{subtype:warning}}]);
  });

  it('does not synthesize success for unfinished tools',async()=>{
    upstream.mockImplementationOnce(async()=>sse(openaiFrame({content:'working'}),openaiFrame({tool_calls:[{index:0,function:{arguments:'{'}}]}),'data: [DONE]\n\n'));
    const response=await chat('combo',{stream:true});
    expect(await response.text()).toContain('stream_incomplete');
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('uses the last ten account samples across models and opens at exactly half',async()=>{
    const stub=coordinator();
    for (const [i,value] of [...'SSSSSSSSSSFSFSFSFSF'].entries()) {
      const key:RoutingKey=[openaiId,i%2?'other':'upstream-openai'];
      await stub.recordOutcome(key,{startedAt:Date.now(),probeId:null,outcome:value==='S'?{kind:'success',ttfbMs:20}:{kind:'transient',status:503,retryUntil:0}});
      expect((await health(key))?.state).toBe(i===18?'open':'closed');
    }
  });

  it('waits for five samples before opening on intermittent transient failures',async()=>{
    for (const [i,value] of [...'FSFSF'].entries()) {
      await coordinator().recordOutcome(openaiKey(),{startedAt:Date.now(),probeId:null,outcome:value==='S'?{kind:'success',ttfbMs:20}:{kind:'transient',status:503,retryUntil:0}});
      expect((await health(openaiKey()))?.state).toBe(i===4?'open':'closed');
    }
  });
  const cooldown = (key:RoutingKey, retryUntil=0) => coordinator().recordOutcome(key, {
    startedAt:Date.now(),probeId:null,outcome:{kind:'transient',status:429,retryUntil},
  });

  it('admits only one override across concurrent aliases and models of an account',async()=>{
    const keys:RoutingKey[]=[openaiKey(),[openaiId,'other-model']];
    await Promise.all(keys.map(k=>cooldown(k)));
    const claims=await Promise.all(Array.from({length:16},(_,i)=>coordinator().claimProbe(keys[i%2]!,String(i),true)));
    expect(claims.filter(c=>c.admitted)).toHaveLength(1);
    expect(claims.find(c=>c.admitted)?.override).toBe(true);
    expect((await chat('openai-only')).status).toBe(429);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('routes concurrent full-cooldown requests through one in-flight probe',async()=>{
    await cooldown(openaiKey());
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>release=resolve);
    upstream.mockImplementation(async()=>{ await gate; return openaiCompletion(); });
    const first=chat('openai-only');
    try {
      await vi.waitFor(()=>expect(upstream).toHaveBeenCalledOnce());
      const others=await Promise.all(Array.from({length:6},()=>chat('openai-only')));
      expect(others.map(r=>r.status)).toEqual(Array(6).fill(429));
      expect(upstream).toHaveBeenCalledOnce();
    } finally { release(); }
    expect((await first).status).toBe(200);
  });

  it('retains a concurrent Retry-After even when a probe succeeds',async()=>{
    const breaker=coordinator();
    await cooldown(openaiKey());
    await breaker.claimProbe(openaiKey(),'early',true);
    await cooldown(openaiKey(), Date.now()+15000);
    await breaker.recordOutcome(openaiKey(),{startedAt:Date.now(),probeId:'early',outcome:{kind:'success',ttfbMs:10}});
    expect((await breaker.claimProbe(openaiKey(),'retry',true)).admitted).toBe(false);
  });

  it('skips a busy probe for the next cooling account',async()=>{
    await cooldown(openaiKey());
    await cooldown([anthropicId,'upstream-claude']);
    await coordinator().claimProbe(openaiKey(),'busy',true);
    upstream.mockImplementationOnce(async()=>claudeCompletion());
    expect((await chat('combo')).status).toBe(200);
    expect(upstream.mock.calls.map(([url])=>url)).toEqual([anthropicUrl]);
  });

  it('rejects long overrides, auth holds and short Retry-After, including other models',async()=>{
    const breaker=coordinator();
    await cooldown(openaiKey());
    for (const probeId of ['one','two']) {
      expect((await breaker.claimProbe(openaiKey(),probeId,true)).admitted).toBe(true);
      await breaker.recordOutcome(openaiKey(),{startedAt:Date.now(),probeId,outcome:{kind:'transient',status:503,retryUntil:0}});
    }
    expect((await breaker.claimProbe(openaiKey(),'too-early',true)).admitted).toBe(false);
    const soft:RoutingKey=[openaiId,'soft'];
    await cooldown(soft);
    await breaker.recordOutcome(soft,{startedAt:Date.now(),probeId:null,outcome:{kind:'reauth',status:403,retryUntil:0}});
    expect((await breaker.claimProbe(soft,'auth',true)).admitted).toBe(false);
    const hard:RoutingKey=[openaiId,'hard'];
    await cooldown(hard,Date.now()+15000);
    await breaker.clearAccount(openaiId,true);
    expect((await breaker.claimProbe(hard,'retry-after',true)).admitted).toBe(false);
    expect((await breaker.claimProbe(soft,'other',true)).admitted).toBe(false);
  });
  it('stores the original rejection code before routing without an upstream attempt',async()=>{
    const response=await exports.default.fetch('https://router.test/v1/chat/completions',{method:'POST',headers,body:'{'});
    expect(response.status).toBe(400);
    await vi.waitFor(async()=>expect(await env.DB.prepare('SELECT error_code,error_reason,attempts FROM usage_logs WHERE request_id=?')
      .bind(response.headers.get('x-request-id')).first()).toMatchObject({error_code:'invalid_json',error_reason:expect.stringContaining('JSON'),attempts:'[]'}));
  });
  it('tries the shortest cooldown first and continues through all soft-open fallbacks', async () => {
    const breaker = coordinator();
    const fail = {startedAt:Date.now(), probeId:null, outcome:{kind:'transient' as const,status:429,retryUntil:0}};
    await breaker.recordOutcome(openaiKey(), fail);
    await breaker.claimProbe(openaiKey(), 'prior', true);
    await breaker.recordOutcome(openaiKey(), {...fail,probeId:'prior'});
    await breaker.recordOutcome([anthropicId,'upstream-claude'], fail);
    upstream.mockImplementationOnce(async()=>new Response(null,{status:503})).mockImplementationOnce(async()=>new Response(null,{status:503})).mockImplementationOnce(async()=>openaiCompletion());
    const result = await chat('combo');
    expect(result.status).toBe(200);
    expect(upstream.mock.calls.map(([url])=>url)).toEqual([anthropicUrl,anthropicUrl,openaiUrl]);
    await vi.waitFor(async()=>{
      const attempts = await env.DB.prepare('SELECT attempts FROM usage_logs WHERE request_id=?').bind(result.headers.get('x-request-id')).first<string>('attempts');
      expect(JSON.parse(attempts ?? '[]')).toMatchObject([{status:503,cooldownOverride:true},{status:503,cooldownOverride:true},{status:200,cooldownOverride:true}]);
    });
  });

  it('tries a cooling fallback after the ready provider fails', async()=>{
    await coordinator().recordOutcome([anthropicId,'upstream-claude'],{startedAt:Date.now(),probeId:null,outcome:{kind:'transient',status:429,retryUntil:0}});
    upstream.mockImplementationOnce(async()=>new Response(null,{status:502})).mockImplementationOnce(async()=>new Response(null,{status:502})).mockImplementationOnce(async()=>claudeCompletion());
    expect((await chat('combo')).status).toBe(200);
    expect(upstream.mock.calls.map(([url])=>url)).toEqual([openaiUrl,openaiUrl,anthropicUrl]);
  });

  it('records the reason when Retry-After blocks the only candidate',async()=>{
    await coordinator().recordOutcome(openaiKey(),{startedAt:Date.now(),probeId:null,outcome:{kind:'transient',status:502,retryUntil:Date.now()+60000}});
    const res=await chat('openai-only');
    expect(res.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
    await vi.waitFor(async()=>expect(await env.DB.prepare('SELECT error_code,error_reason,intended_target,attempts FROM usage_logs WHERE request_id=?')
      .bind(res.headers.get('x-request-id')).first()).toMatchObject({error_code:'no_provider',error_reason:expect.stringContaining('Retry in'),intended_target:'openai/upstream-openai',attempts:'[]'}));
  });
  it("requires an active router key on both endpoints", async () => {
    const unauthorized = await exports.default.fetch("https://router.test/v1/models");
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(unauthorized.headers.get("X-Request-Id")).toBeTruthy();
    expect(await unauthorized.json()).toMatchObject({ error: { code: "invalid_api_key" } });

    await env.DB.prepare("UPDATE router_keys SET revoked_at = unixepoch()").run();
    expect((await chat("combo")).status).toBe(401);
    await env.DB.prepare("UPDATE router_keys SET revoked_at = NULL, created_at = 1, expires_at = 2").run();
    expect((await chat("combo")).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("lists configured aliases and distinguishes missing models from unconfigured routes", async () => {
    const result = await exports.default.fetch("https://router.test/v1/models", { headers });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toMatchObject({ object: "list", data: [
      { id: "claude-only", object: "model", owned_by: "anyrouter" },
      { id: "combo" }, { id: "openai-only" },
    ] });
    expect((await chat("disabled")).status).toBe(404);
    expect((await chat("no-such-model")).status).toBe(404);
    expect((await chat("empty")).status).toBe(503);
    expect(upstream.mock.calls.every(([url]) => String(url).endsWith("/v1/models"))).toBe(true);
  });

  it("rejects malformed, unsupported and oversized input without contacting a provider", async () => {
    const invalid = await exports.default.fetch("https://router.test/v1/chat/completions", { method: "POST", headers, body: "{" });
    expect(invalid.status).toBe(400);
    const search = await chat("combo", { search: "native" });
    expect(search.status).toBe(400);
    expect(await search.json()).toMatchObject({ error: { param: "search" } });
    const unsupported = await chat("combo", { n: 2 });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ error: { param: "n" } });
    expect((await chat("combo", { messages: [{ role: "user", content: "a".repeat(1024 * 1024) }] })).status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("keeps unauthenticated and oversized POSTs out of the limiter without reading their bodies", async () => {
    let reads = 0;
    const before = largeSlotInFlight();
    const invalid = { Authorization: `Bearer ar_${"02".repeat(32)}` };
    const rejected = async (size: number, auth: HeadersInit) => {
      const requestHeaders = new Headers(auth);
      requestHeaders.set("Content-Length", String(size));
      const request = new Request("https://router.test/v1/chat/completions", {
        method: "POST", headers: requestHeaders, body: new ReadableStream<Uint8Array>({
          pull(controller) { reads++; controller.error(new Error("Rejection must not read the body")); },
        }, { highWaterMark: 0 }),
      });
      const response = await app.fetch(request, env);
      expect(request.bodyUsed).toBe(false);
      return response;
    };
    const results = await Promise.all(Array.from({ length: 12 }, () => rejected(300_000, invalid)));
    expect(results.map((res) => res.status)).toEqual(Array(12).fill(401));
    expect((await rejected(1024 * 1024 + 1, {})).status).toBe(401);
    const oversized = await rejected(1024 * 1024 + 1, { "x-api-key": token });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: { code: "body_too_large" } });
    expect(reads).toBe(0);
    expect(largeSlotInFlight()).toBe(before);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("holds the configured large POST slot through SSE until the client aborts", async () => {
    upstream.mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(openaiFrame({ content: "first" }))); },
    }), { headers: { "Content-Type": "text/event-stream" } })).mockImplementation(async () => openaiCompletion());
    const ctx = createExecutionContext();
    const aborter = new AbortController();
    const bindings = { ...env, LARGE_REQ_SLOTS: "1" };
    const large = (stream: boolean, signal?: AbortSignal) => {
      const body = JSON.stringify({ model: "openai-only", stream, messages: [{ role: "user", content: "a".repeat(300_000) }] });
      return app.request("https://router.test/v1/chat/completions", {
        method: "POST", headers: { ...headers, "Content-Length": String(body.length) }, body, signal,
      }, bindings, ctx);
    };
    try {
      const first = await large(true, aborter.signal);
      expect(first.status).toBe(200);
      expect(largeSlotInFlight()).toBe(1);
      const busy = await large(false);
      expect(busy.status).toBe(503);
      expect(busy.headers.get("Retry-After")).toBe("1");
      expect(await busy.json()).toMatchObject({ error: { code: "server_busy" } });
      expect(upstream).toHaveBeenCalledTimes(1);
      aborter.abort();
      await first.body?.cancel().catch(() => {});
      expect(largeSlotInFlight()).toBe(0);
      expect((await large(false)).status).toBe(200);
    } finally {
      aborter.abort();
      await waitOnExecutionContext(ctx);
    }
  });

  it("rewrites model aliases and uses the server-side OpenAI credential", async () => {
    upstream.mockImplementationOnce(async () => openaiCompletion());
    const result = await chat("combo", { search: "off" });
    expect(await result.json()).toMatchObject({ model: "combo", choices: [{ message: { content: "hello" } }] });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]?.[0]).toBe(openaiUrl);
    expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer fake-openai");
    expect(requestBody(0)).toMatchObject({ model: "upstream-openai", messages });
    expect(requestBody(0)).not.toHaveProperty("search");
  });

  it("falls back on 429 and honors Retry-After across aliases for the same account/model", async () => {
    upstream.mockImplementationOnce(async () => new Response("do not expose this", { status: 429, headers: { "Retry-After": "45" } }))
      .mockImplementationOnce(async () => claudeCompletion());
    const result = await chat("combo");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ model: "combo", choices: [{ message: { content: "bonjour" } }],
      usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 } });
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([openaiUrl, anthropicUrl]);
    await vi.waitFor(async () => expect(await health(openaiKey())).toMatchObject({ state: "open", status: 429 }));
    await vi.waitFor(async () => {
      const row = await env.DB.prepare("SELECT attempts FROM usage_logs WHERE request_id = ?").bind(result.headers.get("x-request-id")).first<{ attempts: string }>();
      expect(JSON.parse(row?.attempts ?? "[]")).toMatchObject([{ status: 429 }, { accountId: anthropicId, status: 200 }]);
    });
    const next = await chat("openai-only");
    expect(next.status).toBe(429);
    expect(Number(next.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(next.headers.get("Retry-After"))).toBeLessThanOrEqual(45);
    expect(await next.text()).not.toContain("do not expose this");
    expect(upstream).toHaveBeenCalledTimes(2);
    expect((await health([anthropicId, "upstream-claude"]))?.open_until ?? 0).toBe(0);
  });

  it("falls back on 5xx without exposing the provider error", async () => {
    upstream.mockImplementation(async url => new Response("raw-upstream-secret", { status: url === openaiUrl ? 503 : 502 }));
    const result = await chat("combo");
    expect(result.status).toBe(502);
    expect(await result.text()).not.toContain("raw-upstream-secret");
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([openaiUrl, openaiUrl, anthropicUrl, anthropicUrl]);
  });

  it("translates function definitions, calls and grouped tool results for Anthropic", async () => {
    const tools = ["get_weather", "get_time"].map((name) => ({ type: "function", function: {
      name, parameters: { type: "object", properties: { city: { type: "string" } } },
    } }));
    upstream.mockImplementationOnce(async () => claudeCompletion({ stop_reason: "tool_use", content: [
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Jakarta" } },
      { type: "tool_use", id: "toolu_2", name: "get_time", input: {} },
    ] })).mockImplementationOnce(async () => claudeCompletion());

    const context = [{ role: "developer", content: "Use tools as needed" }, ...messages];
    const first = await chat("claude-only", { messages: context, tools, tool_choice: "required", parallel_tool_calls: false });
    const data = await first.json<{ choices: { finish_reason: string; message: object }[] }>();
    expect(first.status).toBe(200);
    expect(data.choices[0]).toMatchObject({ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
      { id: "toolu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Jakarta"}' } },
      { id: "toolu_2", type: "function", function: { name: "get_time", arguments: "{}" } },
    ] } });
    expect(requestBody(0)).toMatchObject({
      model: "upstream-claude", max_tokens: 1024, system: [{ type: "text", text: "Use tools as needed" }],
      tools: [{ name: "get_weather", input_schema: { type: "object" } }, { name: "get_time" }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    });
    expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("x-api-key")).toBe("fake-anthropic");

    const second = await chat("claude-only", { tools, tool_choice: "none", messages: [
      ...context, data.choices[0]!.message,
      { role: "tool", tool_call_id: "toolu_1", content: "Sunny" },
      { role: "tool", tool_call_id: "toolu_2", content: "12:00" },
    ] });
    expect(second.status).toBe(200);
    await second.text();
    expect(requestBody(1).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Jakarta" } },
        { type: "tool_use", id: "toolu_2", name: "get_time", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "Sunny" }] },
        { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "12:00" }] },
      ] },
    ]);
  });

  it("compresses tool results across Chat, native Messages, and Responses and supports opt-out", async () => {
    upstream.mockImplementation(async (url) => url === anthropicUrl ? claudeCompletion() : openaiCompletion());
    const header = "x-anyrouter-saved-tokens";
    const expected = String(Math.floor((noisyToolOutput.length - cleanedToolOutput.length) / 4));
    const chatHistory = toolRound("round", noisyToolOutput);
    const result = await chat("openai-only", { messages: chatHistory });
    expect(result.status).toBe(200);
    expect(result.headers.get(header)).toBe(expected);
    expect(requestBody(0).messages[1].content).toBe(cleanedToolOutput);
    await result.text();

    const native = await exports.default.fetch("https://router.test/v1/messages", { method: "POST", headers,
      body: JSON.stringify({ model: "claude-only", max_tokens: 32, messages: [
        ...messages, { role: "assistant", content: [
          { type: "tool_use", id: "result", name: "shell", input: { command: "ls" } },
          { type: "tool_use", id: "error", name: "shell", input: { command: "test" } },
        ] }, { role: "user", content: [
          { type: "tool_result", tool_use_id: "result", content: noisyToolOutput },
          { type: "tool_result", tool_use_id: "error", is_error: true, content: toolStack },
        ] },
      ] }),
    });
    expect(native.status).toBe(200);
    expect(native.headers.get(header)).toBe(expected);
    expect(requestBody(1).messages[2].content).toMatchObject([
      { content: cleanedToolOutput }, { is_error: true, content: toolStack },
    ]);
    await native.text();

    const responses = await exports.default.fetch("https://router.test/v1/responses", { method: "POST", headers,
      body: JSON.stringify({ model: "openai-only", input: [
        { type: "function_call", call_id: "result", name: "shell", arguments: "{}" },
        { type: "function_call_output", call_id: "result", output: noisyToolOutput },
      ] }),
    });
    expect(responses.status).toBe(200);
    expect(responses.headers.get(header)).toBe(expected);
    expect(requestBody(2).messages[1].content).toBe(cleanedToolOutput);
    await responses.text();

    const optedOut = await chat("openai-only", { messages: chatHistory }, { ...headers, "x-anyrouter-no-compress": "1" });
    expect(optedOut.status).toBe(200);
    expect(optedOut.headers.get(header)).toBe("0");
    expect(requestBody(3).messages[1].content).toBe(noisyToolOutput);
    await optedOut.text();
    await vi.waitFor(async () => {
      const row = await env.DB.prepare("SELECT saved_tokens, saved_chars FROM usage_logs WHERE request_id = ?")
        .bind(result.headers.get("x-request-id")).first();
      expect(row).toEqual({ saved_tokens: Number(expected), saved_chars: noisyToolOutput.length - cleanedToolOutput.length });
    });
  });

  it("keeps OpenAI tool deltas and emits the requested alias in SSE", async () => {
    const delta = { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
    upstream.mockImplementationOnce(async () => sse(openaiFrame({ role: "assistant" }), openaiFrame(delta), openaiFrame({}, "tool_calls"), "data: [DONE]\n\n"));
    const result = await chat("combo", { stream: true });
    expect(result.headers.get("Content-Type")).toContain("text/event-stream");
    expect(result.headers.get("Cache-Control")).toContain("no-transform");
    const frames = packets(await result.text());
    expect(frames[1]).toMatchObject({ model: "combo", choices: [{ delta }] });
    expect(frames.at(-1)).toBe("[DONE]");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("falls back before committing SSE and translates split Anthropic text, parallel tool args and usage", async () => {
    const claude = [
      claudeFrame("message_start", { message: { id: "msg_stream", usage: { input_tokens: 4, output_tokens: 0 } } }),
      claudeFrame("ping"),
      claudeFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      claudeFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Cuaca ☀" } }),
      claudeFrame("content_block_stop", { index: 0 }),
      claudeFrame("content_block_start", { index: 1, content_block: { type: "tool_use", id: "toolu_a", name: "weather", input: {} } }),
      claudeFrame("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } }),
      claudeFrame("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '"Jakarta"}' } }),
      claudeFrame("content_block_stop", { index: 1 }),
      claudeFrame("content_block_start", { index: 2, content_block: { type: "tool_use", id: "toolu_b", name: "time", input: {} } }),
      claudeFrame("content_block_stop", { index: 2 }),
      claudeFrame("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 6 } }),
      claudeFrame("message_stop"),
    ].join("");
    const encoder = new TextEncoder();
    const bytes = encoder.encode(claude);
    const middleOfSun = encoder.encode(claude.slice(0, claude.indexOf("☀"))).length + 1;
    upstream.mockImplementationOnce(async () => sse('data: {"error":{"code":"rate_limit_exceeded","message":"private"}}\n\n'))
      .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, middleOfSun));
          controller.enqueue(bytes.slice(middleOfSun));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } }));

    const result = await chat("combo", { stream: true, stream_options: { include_usage: true } });
    expect(result.status).toBe(200);
    const text = await result.text();
    expect(text).not.toContain("private");
    const frames = packets(text);
    expect(frames[1]).toMatchObject({ choices: [{ delta: { content: "Cuaca ☀" } }], usage: null });
    expect(frames[2]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, id: "toolu_a" }] } }] });
    expect(frames[3]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] });
    expect(frames[4]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Jakarta"}' } }] } }] });
    expect(frames[5]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 1, id: "toolu_b" }] } }] });
    expect(frames[6]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: "{}" } }] } }] });
    expect(frames.at(-3)).toMatchObject({ choices: [{ finish_reason: "tool_calls" }] });
    expect(frames.at(-2)).toMatchObject({ model: "combo", choices: [], usage: { total_tokens: 10 } });
    expect(frames.at(-1)).toBe("[DONE]");
    await vi.waitFor(async () => expect(await health(openaiKey())).toMatchObject({ state: "open", status: 429 }));
  });

  it("starts streaming before upstream EOF and cancels upstream when the client stops reading", async () => {
    const firstChunk = new TextEncoder().encode(openaiFrame({ role: "assistant", content: "partial" }));
    const cancelled = new Promise<void>((resolve) => {
      upstream.mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(firstChunk); },
        cancel() { resolve(); },
      }), { headers: { "Content-Type": "text/event-stream" } }));
    });
    // Consume the stream directly; the loopback test RPC can keep a reference to response bodies.
    const result = await app.request("https://router.test/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify({ model: "combo", messages, stream: true }),
    }, env);
    expect(result.status).toBe(200);
    const reader = result.body!.getReader();
    try {
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("partial");
    } finally {
      await reader.cancel();
    }
    await cancelled;
    await vi.waitFor(async()=>expect(await env.DB.prepare(`SELECT json_extract(attempts,'$[0].stream.abortSide') AS side,http_status FROM usage_logs WHERE request_id=?`)
      .bind(result.headers.get('x-request-id')).first()).toMatchObject({side:'client',http_status:499}));
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await health(openaiKey())).toBeUndefined();
  });

  it("reports a truncated stream without replaying it through another provider", async () => {
    upstream.mockImplementationOnce(async () => sse(openaiFrame({ role: "assistant", content: "partial" })));
    const result = await chat("combo", { stream: true });
    expect(result.status).toBe(200);
    const frames = packets(await result.text());
    expect(frames[0]).toMatchObject({ choices: [{ delta: { content: "partial" } }] });
    expect(frames[1]).toMatchObject({ error: { code: "stream_incomplete" } });
    await vi.waitFor(async()=>{
      const metrics=await env.DB.prepare(`SELECT json_extract(attempts,'$[0].stream') AS details FROM usage_logs WHERE request_id=?`)
        .bind(result.headers.get('x-request-id')).first<string>('details');
      const stream=JSON.parse(metrics ?? '{}');
      expect(stream).toMatchObject({abortSide:'upstream',subtype:'premature_eof',durationMs:expect.any(Number),requestBytes:new TextEncoder().encode(String(upstream.mock.calls[0]![1]!.body)).length});
      expect(stream.bytesStreamed).toBeGreaterThan(0);
    });
    expect(frames).not.toContain("[DONE]");
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect(await health(openaiKey())).toMatchObject({ state: "closed", status: 502, consecutive_failures: 1 }));
  });

  it("routes only the provider models selected as active for an account", async () => {
    const freepiId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO provider_accounts (id, provider, secret_ref) VALUES (?, 'freepi', 'test-freepi')")
      .bind(freepiId).run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO provider_models (account_id, model_id, enabled) VALUES (?, 'particle', 0)").bind(freepiId),
      env.DB.prepare("INSERT INTO provider_models (account_id, model_id, enabled) VALUES (?, 'glm-5.3-flash', 1)").bind(freepiId),
    ]);
    upstream.mockImplementation(async (url) => {
      if (String(url) === "https://api.freepi.ai/client-version") {
        return Response.json({ min: "0.6.28", latest: "0.6.32", models: [{ id: "particle" }, { id: "glm-5.3-flash" }] });
      }
      return Response.json({
        id: "chatcmpl_fp", model: "upstream", object: "chat.completion", created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      });
    });

    const disabled = await chat("freepi/particle");
    expect(disabled.status).toBe(404);
    await disabled.text();
    const completions = () => upstream.mock.calls.filter(([url]) => String(url) === "https://api.freepi.ai/v1/chat/completions");
    expect(completions()).toHaveLength(0);

    const enabled = await chat("freepi/glm-5.3-flash");
    expect(enabled.status).toBe(200);
    await enabled.text();
    expect(completions()).toHaveLength(1);
    expect(JSON.parse(completions()[0]?.[1]?.body as string)).toMatchObject({ model: "glm-5.3-flash" });
  });

  it("persists independent breaker rows and never shortens an existing Retry-After", async () => {
    const breaker = coordinator();
    const startedAt = Date.now();
    const until = startedAt + 60_000;
    const failure = (status: number, retryUntil: number) => ({
      startedAt, probeId: null, outcome: { kind: "transient" as const, status, retryUntil },
    });
    await breaker.recordOutcome(openaiKey(), failure(429, until));
    await breaker.recordOutcome(openaiKey(), failure(502, until - 20_000));
    expect(await health([openaiId, "other-model"])).toBeUndefined();
    const persisted = await runInDurableObject(breaker, (_instance, state) =>
      state.storage.sql.exec("SELECT state, open_until, status FROM routing_targets WHERE account_id = ? AND upstream_model = ?", ...openaiKey()).one());
    expect(persisted).toEqual({ state: "open", open_until: until, status: 429 });
  });

  it("shapes FreePi requests like the free-pi CLI (session, client version, turn)", async () => {
    const freepiId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO provider_accounts (id, provider, secret_ref) VALUES (?, 'freepi', 'test-freepi')")
      .bind(freepiId).run();
    const completionsUrl = "https://api.freepi.ai/v1/chat/completions";
    const clientVersionUrl = "https://api.freepi.ai/client-version";
    upstream.mockImplementation(async (url) => {
      if (String(url) === clientVersionUrl) {
        return Response.json({ min: "0.6.28", latest: "0.6.32", models: [{ id: "particle" }] });
      }
      return Response.json({
        id: "chatcmpl_fp", model: "deepseek-v4-flash", object: "chat.completion", created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      });
    });

    const first = await chat("freepi/particle");
    expect(first.status).toBe(200);
    await first.text();
    const followUp = await chat("freepi/particle", { messages: [
      ...messages,
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "sunny" },
    ] });
    expect(followUp.status).toBe(200);
    await followUp.text();
    const nextTurn = await chat("freepi/particle", { messages: [...messages, { role: "user", content: "second" }] });
    expect(nextTurn.status).toBe(200);
    await nextTurn.text();

    const calls = upstream.mock.calls.filter(([url]) => String(url) === completionsUrl);
    expect(calls).toHaveLength(3);
    const header = (index: number, name: string) => new Headers(calls[index]?.[1]?.headers).get(name);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(header(0, "Authorization")).toBe("Bearer fake-freepi");
    expect(header(0, "x-client-version")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(header(0, "x-ad-context")).toBeNull();
    const sessionId = header(0, "x-session-id");
    expect(sessionId).toMatch(uuid);
    expect(header(1, "x-session-id")).toBe(sessionId);
    expect(header(2, "x-session-id")).toBe(sessionId);
    const turnId = header(0, "x-turn-id");
    expect(turnId).toMatch(uuid);
    expect(header(1, "x-turn-id")).toBe(turnId);
    expect(header(2, "x-turn-id")).not.toBe(turnId);
    for (const absent of ["x-client-os", "x-client-arch", "x-gravity-context"]) {
      expect(header(0, absent)).toBeNull();
    }
    expect(header(0, "x-freepi-ad-token")).toBeNull();
    const body = JSON.parse(calls[0]?.[1]?.body as string);
    expect(body).toMatchObject({ model: "particle", messages });
  });
});
