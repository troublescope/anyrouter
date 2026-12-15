import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import type { D1Migration } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminConfig, CreatedRouterKey } from "../src/admin/contracts";
import { decryptCredential, hashRouterKey } from "../src/credentials";
import type { EncryptedCredential } from "../src/credentials";
import { app } from "../src/index";
import { STREAM_OBJECT } from "../src/account-cooldown";
import { DEFAULT_TOKEN_SAVER_SETTINGS } from "../src/token-saver";

const origin = "https://router.test";
const testEnv = env as Cloudflare.Env & { TEST_MIGRATIONS: D1Migration[] };
const validAuth = `Basic ${btoa("admin:test-admin-password")}`;
const wrongUser = `Basic ${btoa("other:test-admin-password")}`;
const wrongPass = `Basic ${btoa("admin:wrong-password")}`;
const malformed = "Basic not-valid-base64!!!";
const fetchMock = vi.fn<typeof fetch>();

beforeAll(async () => {
  await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  fetchMock.mockReset().mockImplementation(async (url) => {
    if (String(url) === "https://api.openai.com/v1/chat/completions") return Response.json({
      id: "chatcmpl_test", object: "chat.completion", created: 1, model: "openai-real",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
    throw new Error("Unexpected upstream URL");
  });
  vi.stubGlobal("fetch", fetchMock);
  await env.DB.batch(["traffic_minutes", "usage_logs", "provider_models", "models", "provider_accounts", "router_keys"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

afterEach(() => vi.unstubAllGlobals());

function admin(path: string, { auth = validAuth, origin: sender = origin, method = "GET", body, ip }: {
  auth?: string; origin?: string; method?: string; body?: object; ip?: string;
} = {}) {
  const headers = new Headers({ Origin: sender });
  if (auth) headers.set("Authorization", auth);
  if (ip) headers.set("CF-Connecting-IP", ip);
  if (body) headers.set("Content-Type", "application/json");
  return exports.default.fetch(`${origin}/admin${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function addAccount(label: string, key: string) {
  const response = await admin("/api/accounts", { method: "POST", body: { label, provider: "openai", apiKey: key } });
  expect(response.status).toBe(201);
  return (await response.json<{ id: string }>()).id;
}

async function config() {
  const response = await admin("/api/config");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json<AdminConfig>();
}

describe("admin dashboard", () => {
  it('validates, saves and clears key budgets without changing model scope', async () => {
    const created = await admin('/api/keys', {method:'POST',body:{label:'team',allowedModels:['chat']}});
    const { key } = await created.json<CreatedRouterKey>();
    const path = `/api/keys/${key.id}/budget`;
    const body = {dailyUsd:0.25,monthlyUsd:3,budgetAction:'block'};
    expect((await admin(path,{method:'PUT',body:{...body,dailyUsd:-1}})).status).toBe(400);
    expect((await admin(path,{method:'PUT',body})).status).toBe(204);
    expect((await config()).keys[0]).toMatchObject({...body,allowedModels:['chat']});
    const cleared = {dailyUsd:null,monthlyUsd:null,budgetAction:'warn'};
    expect((await admin(path,{method:'PUT',body:cleared})).status).toBe(204);
    expect((await config()).keys[0]).toMatchObject(cleared);
  });

  it('protects manual prices through sync, updates changed rows and keeps stale prices on network errors', async () => {
    expect((await admin('/api/pricing',{auth:''})).status).toBe(401);
    const body = {model_id:'OpenAI/GPT-4o',input_per_m:1,output_per_m:7};
    expect((await admin('/api/pricing',{method:'PUT',body})).status).toBe(204);
    let rate = 2;
    fetchMock.mockImplementation(async url => String(url).includes('githubusercontent')
      ? Response.json({'gpt-4o':{input_cost_per_token:rate/1e6,output_cost_per_token:0.000005,cache_creation_input_token_cost:0.000003}})
      : Response.json({data:[{id:'openai/gpt-4o',pricing:{prompt:'0.000002',completion:'0.000005',input_cache_read:'0.000001'}}]}));
    const sync = async () => (await admin('/api/pricing/sync',{method:'POST',body:{}})).json();
    expect(await sync()).toMatchObject([{added:1,failed:false},{added:1,failed:false}]);
    rate = 4;
    expect(await sync()).toMatchObject([{updated:1},{updated:0}]);
    fetchMock.mockRejectedValue(new Error('Offline'));
    expect(await sync()).toMatchObject([{failed:true},{failed:true}]);
    expect(await (await admin('/api/pricing')).json()).toMatchObject([
      {model_id:'gpt-4o',source:'manual',input_per_m:1}, {source:'litellm',input_per_m:4,cache_write_per_m:3},
      {source:'openrouter',cache_read_per_m:1},
    ]);
    expect((await admin('/api/pricing?model_id=gpt-4o',{method:'DELETE'})).status).toBe(204);
    expect(await (await admin('/api/pricing')).json()).toHaveLength(2);
  });

  it('filters UTC cost groups and preserves unknown prices', async () => {
    await env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,provider,http_status,streamed,latency_ms,prompt_tokens,completion_tokens,token_name,cost_usd)
      VALUES ('one','model','openai',200,0,0,1,2,'team',0.1),('two','model','openai',200,0,0,2,3,'team',NULL),
      ('three','model','openai',200,0,0,1,3,'other',1)`).run();
    expect(await (await admin('/api/costs?token_name=team&model=model&provider=openai')).json()).toMatchObject({
      today:0.1,week:0.1,month:0.1,daily:[{tokens:8,unknown:1}],keys:[{name:'team',cost:0.1}],models:[{name:'model',requests:2}],
    });
    expect(await (await admin('/api/costs?from=2020-01-01&to=2020-01-02')).json()).toMatchObject({daily:[],recent:[]});
    expect((await admin('/api/costs?from=invalid')).status).toBe(400);
  });
  it.each(["1h", "24h", "7d"] as const)("serves valid traffic contracts for legacy-null, empty and populated rows (%s)", async range => {
    const empty = await (await exports.default.fetch(`${origin}/admin/api/traffic?range=${range}`, {
      headers: { Authorization: validAuth, "X-Traffic-Cursor": "0" },
    })).json<import("../src/admin/contracts").TrafficData>();
    expect(empty.rows).toEqual([]);
    await env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,provider,http_status,streamed,latency_ms,attempts,created_at)
      VALUES('legacy-null','test','openai',200,0,12,NULL,unixepoch()-10),
      ('terminal-null','test',NULL,503,0,10,'[]',unixepoch()-15)`).run();
    const response = await exports.default.fetch(`${origin}/admin/api/traffic?range=${range}`, {
      headers: { Authorization: validAuth, "X-Traffic-Cursor": "0" },
    });
    expect(response.status).toBe(200);
    const data = await response.json<import("../src/admin/contracts").TrafficData>();
    expect(data.rows.length).toBeGreaterThan(0);
    expect(data.rows.every(row => Number.isInteger(row.bucket) && row.bucket >= 0 && row.bucket < data.size)).toBe(true);
    expect(data.logs.some(row => row.requestId === "legacy-null" && row.reason == null && row.intendedTarget == null)).toBe(true);
  });

  it('keeps a cancelled stream in request totals without charging its latency to the provider', async () => {
    await env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,http_status,error_code,streamed,latency_ms,attempts)
      VALUES('cancel','test',499,'client_disconnected',1,6000,?)`).bind(JSON.stringify([{ accountId:'x',status:499,latencyMs:5900 }])).run();
    const data = await (await exports.default.fetch(`${origin}/admin/api/traffic?range=1h`, {headers:{Authorization:validAuth,'X-Traffic-Cursor':'0'}})).json<import('../src/admin/contracts').TrafficData>();
    expect(data.rows[0]).toMatchObject({providerId:'x',errors:1,cancellations:1,providerLatency:0,latency:6000});
  });
  it("expires stale stream hints and removes finished streams", async () => {
    const tracker = env.ACCOUNT_COOLDOWN.getByName(STREAM_OBJECT);
    const stream = { requestId: "open", keyId: "key", providerId: "provider", startedAt: Date.now() };
    await tracker.trackStream(stream.requestId, stream);
    await tracker.trackStream("expired", { ...stream, requestId:"expired", startedAt:Date.now()-301000 });
    expect(await tracker.openStreams()).toEqual([stream]);
    await tracker.trackStream(stream.requestId);
    expect(await tracker.openStreams()).toEqual([]);
  });

  it("groups traffic by time and separates failover attempts from client outcomes", async () => {
    const attempts = JSON.stringify([{ accountId: "x", status: 503, latencyMs: 20 }, { accountId: "y", status: 200, latencyMs: 80 }]);
    for (const [id, age] of [["first", 0], ["second", 0], ["old", 14400]] as const) {
      await env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,http_status,streamed,latency_ms,attempts,created_at)
        VALUES(?, 'test', 200, 0, 105, ?, unixepoch()-?)`).bind(id, attempts, age).run();
    }
    expect((await admin("/api/traffic?range=30d")).status).toBe(400);
    for (const [range, size, total] of [["1h",30,2],["24h",48,3],["7d",42,3]] as const) {
      const data = await (await admin(`/api/traffic?range=${range}`)).json<import("../src/admin/contracts").TrafficData>();
      expect(data.size).toBe(size);
      expect(data.rows.filter(row => row.final).reduce((sum,row) => sum + row.count,0)).toBe(total);
      expect(data.rows).toContainEqual(expect.objectContaining({ providerId: "x", final: 0, errors: 2, providerLatency: 40, bucket: size-1 }));
      expect(data.rows).toContainEqual(expect.objectContaining({ providerId: "y", final: 1, errors: 0, latency: 210, bucket: size-1 }));
      expect(data.events).toHaveLength(2);
      expect(data.logs).toHaveLength(total);
    }
  });
  it('counts traffic RPCs and KV reads on the protected isolate diagnostics endpoint',async()=>{
    const snapshot=async()=> (await admin('/api/operations')).json<{scope:string;streamRpc:number;kvReads:number}>();
    const before=await snapshot();
    expect(before.scope).toBe('isolate');
    await admin('/api/traffic');
    const after=await snapshot();
    expect(after.streamRpc-before.streamRpc).toBe(1);
    expect(after.kvReads).toBeGreaterThan(before.kvReads);
  });

  it('keeps distinct reasons and intended targets in one router bucket beyond the recent log limit',async()=>{
    const codes=['invalid_api_key','invalid_request','rate_limit_exceeded'];
    await env.DB.batch(Array.from({length:24},(_,i)=>env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,http_status,streamed,latency_ms,attempts,error_code,created_at)
      VALUES(?,?,400,0,7,'[]',?,unixepoch())`).bind(`r${i}`,`model${i%2}`,codes[i%3])));
    const data=await (await exports.default.fetch(`${origin}/admin/api/traffic`,{headers:{Authorization:validAuth,'X-Traffic-Cursor':'0'}})).json<import('../src/admin/contracts').TrafficData>();
    expect(data.logs).toHaveLength(20);
    expect(data.rows).toHaveLength(6);
    expect(new Set(data.rows.map(row=>row.code))).toEqual(new Set(codes));
    for (const row of data.rows) expect(row).toMatchObject({count:4,providerId:'@router',latest:expect.any(Number)});
  });

  it('preserves zero attempts, route and reason in traffic without a provider edge',async()=>{
    await env.DB.prepare(`INSERT INTO usage_logs(request_id,requested_model,http_status,streamed,latency_ms,attempts,error_code,error_reason)
      VALUES('unsent','combo',503,0,7,'[]','no_provider','Check enabled accounts.')`).run();
    const data=await (await exports.default.fetch(`${origin}/admin/api/traffic`,{headers:{Authorization:validAuth,'X-Traffic-Cursor':'0'}})).json<import('../src/admin/contracts').TrafficData>();
    expect(data.events.find(e=>e.requestId==='unsent')).toMatchObject({terminalId:'@no-provider',attempts:[]});
    expect(data.rows.filter(r=>r.providerId.startsWith('@'))).toMatchObject([{target:'combo',providerId:'@no-provider',count:1,errors:1,reason:'Check enabled accounts.'}]);
    expect(data.logs.find(l=>l.requestId==='unsent')).toMatchObject({terminalId:'@no-provider',errorCode:'no_provider',reason:'Check enabled accounts.'});
  });
  it('pages new traffic by insertion order independently of the newest 20 log timestamps', async () => {
    const poll = async (cursor:number) => (await exports.default.fetch(`${origin}/admin/api/traffic`, {
      headers:{ Authorization:validAuth, 'X-Traffic-Cursor':String(cursor) }
    })).json<import('../src/admin/contracts').TrafficData>();
    const before = await poll(0);
    await env.DB.batch(Array.from({length:32},(_,i) => env.DB.prepare(`INSERT INTO usage_logs
      (request_id,requested_model,provider,http_status,streamed,latency_ms,created_at)
      VALUES(?, 'test','old-provider',503,0,123,unixepoch()-?)`).bind(`late-${i}`,i+60)));
    const next = await poll(before.cursor!);
    expect(next.logs).toHaveLength(20);
    expect(next.events).toHaveLength(32);
    expect(next.events.at(-1)).toMatchObject({requestId:'late-31',attempts:[{accountId:'old-provider',status:503,latencyMs:123}]});
    expect((await poll(next.cursor!)).events).toEqual([]);
  });
  it("fails closed without ADMIN_PASSWORD and rejects missing or invalid Basic credentials", async () => {
    const off = await app.request(`${origin}/admin`, undefined, { ...env, ADMIN_PASSWORD: "" });
    expect(off.status).toBe(503);
    for (const auth of ["", "Bearer token", wrongUser, wrongPass, malformed]) {
      const page = await admin("", { auth });
      expect(page.status).toBe(401);
      expect(page.headers.get("WWW-Authenticate")).toContain("Basic realm=");
      expect((await admin("/api/config", { auth })).status).toBe(401);
    }
    expect((await exports.default.fetch(`${origin}/index.html`)).status).toBe(404);
  });

  it("locks out admin sign-in after repeated failed password attempts", async () => {
    const ip = "203.0.113.99";
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        expect((await admin("/api/config", { auth: wrongPass, ip })).status).toBe(401);
      }
      const locked = await admin("/api/config", { ip });
      expect(locked.status).toBe(429);
      expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await locked.json()).toMatchObject({ error: { code: "auth_locked_out" } });
      expect((await admin("/api/config", { auth: wrongPass, ip })).status).toBe(429);
    } finally {
      await env.SEARCH_CACHE.delete(`ratelimit:admin-auth:${ip}`);
    }
    expect((await admin("/api/config", { ip })).status).toBe(200);
  });

  it("returns 503 config_unavailable instead of silent zeros when a stats query fails", async () => {
    const db = env.DB as unknown as { prepare: (sql: string) => unknown };
    const original = db.prepare.bind(env.DB);
    let failed = false;
    db.prepare = ((sql: string) => {
      const stmt = original(sql) as { first: () => Promise<unknown>; all: () => Promise<unknown> };
      if (!failed && /FROM\s+usage_logs/i.test(sql)) {
        failed = true;
        return {
          ...stmt,
          first: async () => { throw new Error("simulated D1 failure"); },
          all: async () => { throw new Error("simulated D1 failure"); },
        };
      }
      return stmt;
    }) as typeof env.DB.prepare;
    try {
      const res = await admin("/api/config");
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: "config_unavailable" } });
    } finally {
      db.prepare = original as typeof env.DB.prepare;
    }
    const recovered = await config();
    expect(typeof recovered.usageSummary.totalRequests).toBe("number");
    expect(Array.isArray(recovered.recentLogs)).toBe(true);
  });

  it("validates and persists global Token Saver settings behind admin authorization", async () => {
    const path = "/api/settings/token-saver";
    const defaults = DEFAULT_TOKEN_SAVER_SETTINGS;
    const settings = { enabled: false, minSize: 4096, recentCap: 8192, oldCap: 1024 };
    const put = (body: object) => admin(path, { method: "PUT", body });
    expect(await (await admin(path)).json()).toEqual(defaults);
    expect((await admin(path, { auth: "" })).status).toBe(401);
    expect((await admin(path, { method: "PUT", body: settings, origin: "https://other.test" })).status).toBe(403);
    expect((await put({ ...settings, oldCap: settings.recentCap + 1 })).status).toBe(400);
    try {
      expect(await (await put(settings)).json()).toEqual(settings);
      expect(await (await admin(path)).json()).toEqual(settings);
      expect((await config()).tokenSaver).toEqual(settings);
      expect(await env.DB.prepare("SELECT enabled, min_size, recent_cap, old_cap FROM token_saver_settings").first())
        .toEqual({ enabled: 0, min_size: 4096, recent_cap: 8192, old_cap: 1024 });
    } finally {
      expect((await put(defaults)).status).toBe(200);
    }
  });

  it("fails Antigravity login clearly when ANTIGRAVITY_CLIENT_SECRET is not configured", async () => {
    const response = await admin("/api/antigravity/poll", {
      method: "POST",
      body: { code: "test-code", label: "Antigravity" },
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "antigravity_upstream_error", message: expect.stringContaining("ANTIGRAVITY_CLIENT_SECRET") },
    });
  });

  it("serves only signed-in browser requests for the real Vite HTML and assets", async () => {
    const response = await admin("");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    const html = await response.text();
    expect(html).toContain("<title>Anyrouter</title>");
    const assets = [...html.matchAll(/(?:src|href)="\/admin(\/assets\/[^\"]+)"/g)].map(([, asset]) => asset!);
    expect(assets.length).toBeGreaterThanOrEqual(2);
    for (const path of assets) {
      expect((await admin(path, { auth: "" })).status).toBe(401);
      expect((await exports.default.fetch(`${origin}${path}`)).status).toBe(404);
      const authorized = await admin(path);
      expect(authorized.status).toBe(200);
      await authorized.body?.cancel();
    }
    expect((await admin("/favicon.svg", { auth: "" })).status).toBe(401);
    const favicon = await admin("/favicon.svg");
    expect(favicon.status).toBe(200);
    expect(await favicon.text()).toContain('viewBox="0 0 32 32"');
    for (const [path,size] of [["/favicon-32.png",32],["/apple-touch-icon.png",180]] as const) {
      const icon = await admin(path);
      expect(icon.headers.get("Content-Type")).toContain("image/png");
      const header = new DataView(await icon.arrayBuffer());
      expect([header.getUint32(16),header.getUint32(20)]).toEqual([size,size]);
    }
  });

  it("allows the inline theme bootstrap before CSS under the admin CSP", async () => {
    const response = await admin("");
    expect(response.status).toBe(200);
    const html = await response.text();
    const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? "";
    const bootstrap = /<script>([\s\S]*?)<\/script>/.exec(head);
    if (!bootstrap) throw new Error("Expected an inline theme bootstrap in <head>");
    expect(head.indexOf('rel="stylesheet"')).toBeGreaterThan(bootstrap.index + bootstrap[0].length);

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bootstrap[1]));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const scriptPolicy = response.headers.get("Content-Security-Policy")?.split(";")
      .find((directive) => directive.trim().startsWith("script-src "));
    expect(scriptPolicy).toContain(`'sha256-${hash}'`);
  });

  it("rejects cross-origin mutations even when the Access token is valid", async () => {
    const body = { label: "do not create", provider: "openai", apiKey: "fake-provider-key" };
    const response = await admin("/api/accounts", { method: "POST", body, origin: "https://other.test" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_origin" } });
    expect((await config()).accounts).toEqual([]);
  });

  it("encrypts new provider credentials, rotates with a fresh nonce and never lists plaintext", async () => {
    const id = await addAccount("OpenAI primary", "fake-initial-provider-key");
    const query = env.DB.prepare("SELECT iv, ciphertext FROM provider_credentials WHERE account_id = ?").bind(id);
    const state = await query.first<EncryptedCredential>();
    expect(state).not.toBeNull();
    expect(await decryptCredential(env.ADMIN_CREDENTIALS_KEY, id, state!)).toBe("fake-initial-provider-key");
    await expect(decryptCredential(env.ADMIN_CREDENTIALS_KEY, "another-account", state!)).rejects.toThrow();
    expect(JSON.stringify(await config())).not.toContain("fake-initial-provider-key");
    const rotated = await admin(`/api/accounts/${id}`, { method: "PATCH", body: { apiKey: "fake-replacement-key", enabled: false } });
    expect(rotated.status).toBe(200);
    const latest = await query.first<EncryptedCredential>();
    expect(latest?.iv).not.toBe(state?.iv);
    expect(await decryptCredential(env.ADMIN_CREDENTIALS_KEY, id, latest!)).toBe("fake-replacement-key");
    expect((await config()).accounts).toEqual([{
      id, label: "OpenAI primary", provider: "openai", enabled: false, credentialSource: "encrypted",
      cooldownUntilMs: null, cooldownStatus: null, needsReauth: false, hasProxy: false,
    }]);
    expect((await admin(`/api/accounts/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(await query.first()).toBeNull();
  });

  it("saves combo order atomically and uses a rotated dashboard credential on the next request", async () => {
    const a = await addAccount("A", "fake-key-a");
    const b = await addAccount("B", "fake-key-b");
    const id = "test/combo";
    const path = `/api/combos/${encodeURIComponent(id)}`;
    const routes = [{ accountId: a, upstreamModel: "model-a" }, { accountId: b, upstreamModel: "model-b" }];
    expect((await admin("/api/combos", { method: "POST", body: { id, enabled: true, routes } })).status).toBe(201);
    expect((await admin(`/api/accounts/${a}`, { method: "DELETE" })).status).toBe(409);
    const reversed = [...routes].reverse();
    expect((await admin(path, { method: "PUT", body: { enabled: true, routes: reversed } })).status).toBe(200);
    expect((await admin(path, { method: "PUT", body: { enabled: false, routes: [{ accountId: "missing", upstreamModel: "broken" }] } })).status).toBe(409);
    expect((await config()).combos).toEqual([{ id, enabled: true, strategy: "priority", routes: reversed.map((route) => ({ ...route, weight: 1 })) }]);
    const newKey = await admin("/api/keys", { method: "POST", body: { label: "test" } });
    const { secret } = await newKey.json<CreatedRouterKey>();
    const complete = () => exports.default.fetch(`${origin}/v1/chat/completions`, {
      method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "Hi" }] }),
    });
    const completion = await complete();
    expect(completion.status).toBe(200);
    expect(await completion.json()).toMatchObject({ model: id });
    const upstream = fetchMock.mock.calls.find(([url]) => String(url) === "https://api.openai.com/v1/chat/completions");
    expect(new Headers(upstream?.[1]?.headers).get("Authorization")).toBe("Bearer fake-key-b");
    expect(JSON.parse(String(upstream?.[1]?.body))).toMatchObject({ model: "model-b" });
    const rotated = await admin(`/api/accounts/${b}`, { method: "PATCH", body: { apiKey: "fake-key-b-rotated" } });
    expect(rotated.status).toBe(200);
    expect((await complete()).status).toBe(200);
    const latest = fetchMock.mock.calls.filter(([url]) => String(url) === "https://api.openai.com/v1/chat/completions").at(-1);
    expect(new Headers(latest?.[1]?.headers).get("Authorization")).toBe("Bearer fake-key-b-rotated");
    expect((await admin(path, { method: "DELETE" })).status).toBe(204);
    expect((await config()).combos).toEqual([]);
  });

  it("issues one-time router keys, persists only their hashes and revokes API access", async () => {
    const response = await admin("/api/keys", { method: "POST", body: { label: "Client", expiresInDays: 7 } });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { key, secret } = await response.json<CreatedRouterKey>();
    expect(secret).toMatch(/^ar_[0-9a-f]{64}$/);
    expect(key.expiresAt).toBeGreaterThan(key.createdAt);
    expect(await env.DB.prepare("SELECT key_hash FROM router_keys WHERE id = ?").bind(key.id).first("key_hash"))
      .toBe(await hashRouterKey(secret));
    expect((await config()).keys).toEqual([key]);
    expect(JSON.stringify(await config())).not.toContain(secret);
    expect(JSON.stringify(await config())).not.toContain(await hashRouterKey(secret));
    const headers = { Authorization: `Bearer ${secret}` };
    expect((await exports.default.fetch(`${origin}/v1/models`, { headers })).status).toBe(200);
    expect((await admin(`/api/keys/${key.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await exports.default.fetch(`${origin}/v1/models`, { headers })).status).toBe(401);
    expect((await config()).keys[0]?.revokedAt).toBeGreaterThan(0);
  });
  it("create key returns the plain secret once and it authenticates end to end", async () => {
    const response = await admin("/api/keys", { method: "POST", body: { label: "E2E client", expiresInDays: 30 } });
    expect(response.status).toBe(201);
    const { key, secret } = await response.json<CreatedRouterKey>();
    expect((await exports.default.fetch(`${origin}/v1/models`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(200);
    expect((await admin(`/api/keys/${key.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await admin(`/api/keys/${key.id}?permanent=true`, { method: "DELETE" })).status).toBe(204);
    expect((await config()).keys).toEqual([]);
  });
  it("permanently deletes only revoked keys and can clear the revoked history", async () => {
    const createKeyRow = async (label: string) => {
      const response = await admin("/api/keys", { method: "POST", body: { label } });
      expect(response.status).toBe(201);
      return (await response.json<CreatedRouterKey>()).key;
    };
    const active = await createKeyRow("Active");
    const revokedOne = await createKeyRow("Revoked one");
    const revokedTwo = await createKeyRow("Revoked two");
    // An active key cannot be hard-deleted; revoke first (two-step).
    expect((await admin(`/api/keys/${active.id}?permanent=true`, { method: "DELETE" })).status).toBe(409);
    expect((await admin(`/api/keys/${revokedOne.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await admin(`/api/keys/${revokedTwo.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await admin(`/api/keys/${revokedOne.id}?permanent=true`, { method: "DELETE" })).status).toBe(204);
    expect((await config()).keys.map((k) => k.label)).toEqual(["Revoked two", "Active"]);
    // Deleting again (or an unknown id) is a 404.
    expect((await admin(`/api/keys/${revokedOne.id}?permanent=true`, { method: "DELETE" })).status).toBe(404);
    const cleared = await admin("/api/keys/clear-revoked", { method: "POST", body: {} });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ deleted: 1 });
    expect((await config()).keys.map((k) => k.label)).toEqual(["Active"]);
  });
  it("registers pirouter as a built-in provider account type", async () => {
    expect((await config()).providers).toContain("pirouter");
    const response = await admin("/api/accounts", { method: "POST", body: { label: "PiRouter", provider: "pirouter", apiKey: "sk-pi-test" } });
    expect(response.status).toBe(201);
    const { id } = await response.json<{ id: string }>();
    expect((await config()).accounts.find((a) => a.id === id)?.provider).toBe("pirouter");
  });
  it("lists, picks, and re-edits the active models of an account", async () => {
    const id = await addAccount("OpenAI padded", "fake-openai-key");
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === "https://api.openai.com/v1/models") {
        return Response.json({ data: [{ id: "gpt-a" }, { id: "gpt-b" }] });
      }
      throw new Error(`Unexpected upstream URL ${String(url)}`);
    });

    const initial = await admin(`/api/accounts/${id}/models`);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      configured: false,
      models: [{ id: "gpt-a", enabled: true, custom: false }, { id: "gpt-b", enabled: true, custom: false }],
    });

    const saved = await admin(`/api/accounts/${id}/models`, { method: "PUT", body: { models: [
      { id: "gpt-a", enabled: true },
      { id: "gpt-b", enabled: false },
      { id: "custom-x", enabled: true },
    ] } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, count: 3, enabledCount: 2 });

    const after = await admin(`/api/accounts/${id}/models`);
    expect(await after.json()).toMatchObject({
      configured: true,
      models: [
        { id: "gpt-a", enabled: true },
        { id: "gpt-b", enabled: false },
        { id: "custom-x", enabled: true, custom: true },
      ],
    });
    const rows = await env.DB.prepare("SELECT model_id, enabled FROM provider_models WHERE account_id = ? ORDER BY model_id").bind(id).all();
    expect(rows.results).toEqual([
      { model_id: "custom-x", enabled: 1 },
      { model_id: "gpt-a", enabled: 1 },
      { model_id: "gpt-b", enabled: 0 },
    ]);

    // Re-editing replaces the selection wholesale.
    const emptied = await admin(`/api/accounts/${id}/models`, { method: "PUT", body: { models: [{ id: "gpt-b", enabled: true }] } });
    expect(emptied.status).toBe(200);
    const final = await admin(`/api/accounts/${id}/models`);
    expect(await final.json()).toMatchObject({
      configured: true,
      models: [{ id: "gpt-a", enabled: false }, { id: "gpt-b", enabled: true }],
    });
    expect((await admin(`/api/accounts/${crypto.randomUUID()}/models`)).status).toBe(404);
  });

  it("saves 500+ model selections via diff payload within 256 KiB limit while keeping 16 KiB on other endpoints", async () => {
    const id = await addAccount("OpenRouter Bulk", "sk-or-test");
    const bulkIds = Array.from({ length: 550 }, (_, i) => `provider/model-name-with-prefix-${String(i + 1).padStart(4, "0")}`);

    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url) === "https://api.openai.com/v1/models") {
        return Response.json({ data: bulkIds.map((m) => ({ id: m })) });
      }
      throw new Error(`Unexpected upstream URL ${String(url)}`);
    });

    // Payload > 16 KiB on /accounts/:id/models succeeds (up to 256 KiB) and chunks across D1 batches.
    const disable = bulkIds.slice(0, 300);
    const enable = bulkIds.slice(300);
    const bulkBody = { enable, disable };
    expect(JSON.stringify(bulkBody).length).toBeGreaterThan(16 * 1024);

    const saved = await admin(`/api/accounts/${id}/models`, { method: "PUT", body: bulkBody });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, count: 550, enabledCount: 250 });

    const after = await admin(`/api/accounts/${id}/models`);
    const afterData = await after.json<{ configured: boolean; models: { id: string; enabled: boolean }[] }>();
    expect(afterData.configured).toBe(true);
    expect(afterData.models).toHaveLength(550);
    expect(afterData.models.filter((m) => m.enabled)).toHaveLength(250);

    // Other admin endpoints still enforce 16 KiB limit.
    const oversizedLabel = "x".repeat(17 * 1024);
    const rejected = await admin("/api/accounts", { method: "POST", body: { label: oversizedLabel, provider: "openai", apiKey: "sk-1" } });
    expect(rejected.status).toBe(413);
  });

  it("serves /skills/anyrouter-webfetch/SKILL.md with the request origin only", async () => {
    const res = await app.request("https://example.com/skills/anyrouter-webfetch/SKILL.md");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/markdown");
    const body = await res.text();
    expect(body).toContain("https://example.com/v1/webfetch");
    expect(body).not.toContain("thekai");
    expect(body).not.toContain("workers.dev");
  });
});
