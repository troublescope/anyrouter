/**
 * Scenario runner for the local (no-wrangler) harness. Run via esbuild bundle:
 *
 *   ./node_modules/.bin/esbuild test-local.ts --bundle --platform=node \
 *     --format=esm --alias:cloudflare:workers=./cloudflare-stub.ts \
 *     --outfile=./.local-test.mjs && node ./.local-test.mjs
 * (/tmp is not writable on Termux; delete .local-test.mjs afterwards.)
 *
 * Scenarios: auth, normal, SSE (OpenAI + Anthropic), 429 fallback + cooldown,
 * 500 secrecy, slow-client-abort, dropped stream, validation, Anthropic tool
 * calls, admin auth/reset, usage logging. Two scenarios intentionally assert
 * CURRENT (buggy) behaviour and are labelled "known issue" — see docs report.
 */
import {
  createLocalContext,
  TEST_TOKEN,
  OPENAI_ACCOUNT,
  ANTHROPIC_ACCOUNT,
  TEST_ADMIN_PASSWORD,
} from "./local";
import { installMockFetch, mockProvider } from "./mock-provider";
import { readdirSync } from "node:fs";
import { redact } from "./src/redact";
import { exchangeAntigravityCode, resolveAntigravityClientSecret } from "./src/antigravity-oauth";

// Capture Worker logs so the secrecy scenario can assert on them.
const realLog = console.log;
const captured: string[] = [];
console.error = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };

installMockFetch();
const ctx = createLocalContext();
await ctx.seed();

const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}`, "Content-Type": "application/json" };
const basic = `Basic ${btoa(`admin:${TEST_ADMIN_PASSWORD}`)}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function usageRows(): any[] {
  return ctx.sqlite
    .prepare("SELECT * FROM usage_logs ORDER BY rowid")
    .all()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((r: any) => ({ ...r }));
}

function resetScenario(): void {
  mockProvider.reset("normal");
  ctx.sqlite.exec("DELETE FROM usage_logs");
  ctx.cooldowns.getByName(OPENAI_ACCOUNT).clearCooldown();
  ctx.cooldowns.getByName(ANTHROPIC_ACCOUNT).clearCooldown();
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

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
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
  }
}

await scenario("auth: missing/invalid router key → 401; valid key lists models", async () => {
  const anon = await ctx.fetch("/v1/models");
  assert(anon.status === 401, `expected 401, got ${anon.status}`);
  assert((await anon.json()).error.code === "invalid_api_key", "expected invalid_api_key");

  const ok = await ctx.fetch("/v1/models", { headers: authHeaders });
  assert(ok.status === 200, `expected 200, got ${ok.status}`);
  const body = await ok.json();
  const ids = body.data.map((m: { id: string }) => m.id);
  assert(ids.includes("combo"), `models should include combo, got ${ids}`);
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

await scenario("sse: Anthropic translation with stream_options.include_usage records usage", async () => {
  const res = await chat("claude-only", { stream: true, stream_options: { include_usage: true } });
  assert(res.status === 200, `expected 200, got ${res.status}`);
  const text = await res.text();
  assert(text.includes("mock hello"), "expected translated text");
  assert(text.includes('"prompt_tokens":11'), "expected synthesized usage chunk");
  await ctx.flush();
  const rows = usageRows();
  assert(rows[0].prompt_tokens === 11 && rows[0].completion_tokens === 7,
    `expected usage 11/7, got ${JSON.stringify(rows[0])}`);
});

await scenario("sse: Anthropic without include_usage drops usage [KNOWN ISSUE]", async () => {
  const res = await chat("claude-only", { stream: true });
  assert(res.status === 200, `expected 200, got ${res.status}`);
  await res.text();
  await ctx.flush();
  const rows = usageRows();
  // Documents the bug: tokenUsage is only emitted/captured when the client
  // opts into stream_options.include_usage (anthropic.ts streamAnthropic).
  assert(rows[0].prompt_tokens === null,
    `known-issue check: expected null prompt_tokens today, got ${rows[0].prompt_tokens}`);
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

await scenario("429: first attempt 429 falls back; account cools down for later requests", async () => {
  let n = 0;
  mockProvider.plan = () => (++n === 1 ? "429" : "normal");
  const res = await chat("combo");
  assert(res.status === 200, `expected fallback 200, got ${res.status}`);
  assert(mockProvider.calls.length === 2, `expected 2 attempts, got ${mockProvider.calls.length}`);
  const text = await res.text();
  assert(!text.includes("do-not-expose"), "429 body must not leak to client");

  const cooled = ctx.cooldowns.getByName(OPENAI_ACCOUNT).getCooldown()
    ? { account: OPENAI_ACCOUNT, alias: "openai-only" }
    : { account: ANTHROPIC_ACCOUNT, alias: "claude-only" };
  assert(ctx.cooldowns.getByName(cooled.account).getCooldown()?.status === 429, "expected 429 cooldown");

  const before = mockProvider.calls.length;
  const blocked = await chat(cooled.alias);
  assert(blocked.status === 429, `expected short-circuited 429, got ${blocked.status}`);
  assert(Number(blocked.headers.get("Retry-After")) > 0, "expected Retry-After");
  assert(mockProvider.calls.length === before, "cooled account must not be called");
});

await scenario("500: all providers fail → generic 502, no upstream body or secrets anywhere", async () => {
  mockProvider.setMode("500");
  const res = await chat("combo");
  assert(res.status === 502, `expected 502, got ${res.status}`);
  const text = await res.text();
  assert(!text.includes("raw-upstream-secret"), "upstream body leaked into response");
  assert(mockProvider.calls.length === 2, `expected 2 attempts, got ${mockProvider.calls.length}`);
  await ctx.flush();
  const allLogs = captured.join("\n");
  for (const secret of ["fake-openai-secret", "fake-anthropic-secret", TEST_TOKEN]) {
    assert(!text.includes(secret), `secret in response: ${secret.slice(0, 8)}…`);
    assert(!allLogs.includes(secret), `secret in logs: ${secret.slice(0, 8)}…`);
  }
  const rows = usageRows();
  assert(rows[0].error_code === "upstream_unavailable", `expected upstream_unavailable, got ${rows[0].error_code}`);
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
  assert(ctx.cooldowns.getByName(OPENAI_ACCOUNT).getCooldown() === null,
    "client abort must not cool the account down");
});

await scenario("dropped: mid-stream drop → partial text + stream_incomplete, no [DONE], no fallback", async () => {
  mockProvider.setMode("dropped");
  const res = await chat("openai-only", { stream: true });
  assert(res.status === 200, `expected committed 200, got ${res.status}`);
  const text = await res.text();
  assert(text.includes('"content":"mock "'), "expected first chunk to reach client");
  assert(text.includes("stream_incomplete"), `expected stream_incomplete frame, got: ${text}`);
  assert(!text.includes("[DONE]"), "dropped stream must not claim success");
  assert(mockProvider.calls.length === 1, "committed stream cannot fall back");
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

  ctx.cooldowns.getByName(OPENAI_ACCOUNT).extendCooldown(Date.now() + 60_000, 429);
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
  assert(ctx.cooldowns.getByName(OPENAI_ACCOUNT).getCooldown() === null, "cooldown cleared");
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
  assert((await favicon.text()).includes('viewBox="0 0 64 64"'), "favicon should be the supplied fan-out SVG");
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

const failed = results.filter((r) => !r.ok);
realLog(`\n${results.length - failed.length}/${results.length} scenarios passed`);
if (failed.length) {
  realLog(`Failures: ${failed.map((f) => f.name).join("; ")}`);
  process.exitCode = 1;
}
