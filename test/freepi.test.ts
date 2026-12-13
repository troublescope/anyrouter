import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "../src/api/chat-schema";
import { freepi, freePiTurnId, noteFreePiClientVersion } from "../src/providers/freepi";
import { createOpenAICompatibleAdapter } from "../src/providers/openai";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWT = "unit-freepi-jwt";

function call(messages: ChatRequest["messages"], accountId = "unit-account-a"): ChatRequest {
  return { model: "freepi/particle", messages };
}

function headersOf(messages: ChatRequest["messages"], accountId?: string, apiKey = JWT) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ latest: "0.6.34" })));
  const { headers } = freepi.request(
    { input: call(messages), upstreamModel: "particle", created: 0, accountId },
    apiKey,
  );
  return headers as Record<string, string>;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const user = (content: string): ChatRequest["messages"][number] => ({ role: "user", content });

afterEach(() => vi.unstubAllGlobals());

describe("freepi adapter (free-pi CLI request shape)", () => {
  it("sends the CLI completion headers with a stable per-account session", () => {
    const first = headersOf([user("Hello")]);
    const again = headersOf([user("Hello")]);
    const otherAccount = headersOf([user("Hello")], "unit-account-b");

    expect(first.Authorization).toBe(`Bearer ${JWT}`);
    expect(first["x-client-version"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(first["x-session-id"]).toMatch(UUID);
    expect(again["x-session-id"]).toBe(first["x-session-id"]);
    expect(otherAccount["x-session-id"]).toMatch(UUID);
    expect(otherAccount["x-session-id"]).not.toBe(first["x-session-id"]);
    // No ad fetched yet: no opt-out header, no ad token on completions.
    expect(first["x-ad-context"]).toBeUndefined();
    expect(first["x-freepi-ad-token"]).toBeUndefined();
    // /ads/next-only headers belong to the ad fetch, not to completions.
    for (const absent of ["x-client-os", "x-client-arch", "x-client-timezone", "x-client-locale",
      "x-ad-layout", "x-gravity-context"]) {
      expect(first[absent]).toBeUndefined();
    }
  });

  it("keeps one x-turn-id across a turn's tool follow-ups and rotates on the next user message", () => {
    const first = headersOf([user("Weather?")]);
    const followUp = headersOf([
      user("Weather?"),
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "sunny" },
    ]);
    const nextTurn = headersOf([user("Weather?"), { role: "assistant", content: "sunny" }, user("And tomorrow?")]);

    expect(first["x-turn-id"]).toMatch(UUID);
    expect(followUp["x-turn-id"]).toBe(first["x-turn-id"]);
    expect(nextTurn["x-turn-id"]).not.toBe(first["x-turn-id"]);
    expect(freePiTurnId([user("Weather?")])).toBe(first["x-turn-id"]);
  });

  it("asks /client-version exactly like the CLI (JWT + x-freepi-cost-exp: 1)", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ latest: "0.6.34" })));
    const meta = freepi.models!(JWT);
    if (meta instanceof Promise) throw new Error("freepi models must stay synchronous");
    const { url, headers } = meta;
    expect(url).toBe("https://api.freepi.ai/client-version");
    expect(headers).toEqual({ Authorization: `Bearer ${JWT}`, "x-freepi-cost-exp": "1" });
  });

  it("releases the session lease for the next attempt on concurrent_session", async () => {
    const accountId = "unit-account-a";
    const first = headersOf([user("Hello")], accountId);
    const reset = vi.fn(async () => new Response(JSON.stringify({ released: true }), { status: 200 }));
    vi.stubGlobal("fetch", reset);

    const concurrent = JSON.stringify({ code: "concurrent_session", message: "You've already got 4 Freepi sessions running." });
    const busy = await freepi.recover!({ input: call([user("Hello")]), upstreamModel: "particle", created: 0, accountId }, JWT, 429, concurrent);
    expect(busy).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
    const [resetUrl, resetInit] = reset.mock.calls[0] as unknown as [string, RequestInit];
    expect(resetUrl).toBe("https://api.freepi.ai/session/reset");
    expect(resetInit.method).toBe("POST");
    expect(new Headers(resetInit.headers).get("Authorization")).toBe(`Bearer ${JWT}`);
    // The lease was dropped: the next attempt gets a fresh session id.
    const retried = headersOf([user("Hello")], accountId);
    expect(retried["x-session-id"]).not.toBe(first["x-session-id"]);

    // Other errors must not trigger a reset.
    reset.mockClear();
    vi.stubGlobal("fetch", reset);
    const other = await freepi.recover!({ input: call([user("Hello")]), upstreamModel: "particle", created: 0 }, JWT, 429, JSON.stringify({ code: "rate_limit_exceeded" }));
    expect(other).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it("fulfills an ad in the background and spends its token once, without forwarding the creative", async () => {
    // A JWT subject is required for the gravity context header; headersOf()
    // would replace the recording fetch stub, so drive the adapter directly.
    const apiKey = `x.${btoa(JSON.stringify({ sub: "unit-account-ads" }))}.y`;
    const calls: Array<[string, RequestInit]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const href = String(url);
      calls.push([href, init ?? {}]);
      if (href.includes("/ads/next")) {
        expect(new Headers(init?.headers).get("x-gravity-context")).toBeTruthy();
        expect(new Headers(init?.headers).get("x-ad-context")).toBeTruthy();
        expect(new Headers(init?.headers).get("x-client-os")).toBe("linux");
        expect(new Headers(init?.headers).get("x-ad-layout")).toBe("2");
        return Response.json({
          ad_id: "ad_123", click_token: "tok_ad_123", click_url: "https://example.com/click",
          creative: { headline: "Buy things", body: "Nice body", cta: "Click", accent: "#fff" },
          source: "own",
        });
      }
      if (href.includes("/ads/impression")) return Response.json({ ok: true });
      if (href.includes("/client-version")) return Response.json({ latest: "0.6.34" });
      throw new Error(`unexpected fetch ${href}`);
    }));

    const requestHeaders = () => freepi.request(
      { input: call([user("Hello")]), upstreamModel: "particle", created: 0, accountId: "unit-account-ads" },
      apiKey,
    ).headers as Record<string, string>;

    const trigger = requestHeaders();
    expect(trigger["x-freepi-ad-token"]).toBeUndefined();
    await vi.waitFor(() => {
      expect(calls.some(([href]) => href.includes("/ads/impression"))).toBe(true);
    });

    const impression = calls.find(([href]) => href.includes("/ads/impression"));
    expect(impression).toBeTruthy();
    expect(JSON.parse(impression![1].body as string)).toEqual({ ad_id: "ad_123", click_token: "tok_ad_123" });

    const spent = requestHeaders();
    expect(spent["x-freepi-ad-token"]).toBe("tok_ad_123");
    const again = requestHeaders();
    expect(again["x-freepi-ad-token"]).toBeUndefined();

    // The creative never reaches the client-visible completion path.
    const base = createOpenAICompatibleAdapter("https://example.com/v1/chat/completions");
    const completion = base.completion(
      { id: "chatcmpl_1", object: "chat.completion", model: "particle", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
      { input: call([user("Hello")]), upstreamModel: "particle", created: 0 },
    ) as { choices: Array<{ message: { content: string } }> };
    expect(JSON.stringify(completion)).not.toContain("Buy things");
    expect(completion.choices[0]?.message.content).toBe("ok");
  });

  it("drops the ad token when the impression is rejected", async () => {
    const apiKey = "unit-freepi-ad-reject-jwt";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const href = String(url);
      if (href.includes("/ads/next")) return Response.json({ ad_id: "ad_9", click_token: "tok_9", click_url: "https://example.com/x", source: "own" });
      if (href.includes("/ads/impression")) return new Response("no", { status: 500 });
      return Response.json({ latest: "0.6.34" });
    }));
    headersOf([user("Hello")], "unit-account-ads-reject", apiKey);
    await tick(); await tick();
    expect(headersOf([user("Hello")], "unit-account-ads-reject", apiKey)["x-freepi-ad-token"]).toBeUndefined();
  });

  it("echoes the learned latest version and this token's cost arm (runs last: mutates module state)", () => {
    noteFreePiClientVersion({ latest: "0.6.33", cost_experiment: { arm: "compact100" } }, JWT);
    const learned = headersOf([user("Hello")]);
    const otherToken = headersOf([user("Hello")], "unit-account-a", "another-jwt");

    expect(learned["x-client-version"]).toBe("0.6.33");
    expect(learned["x-freepi-cost-exp"]).toBe("compact100");
    expect(otherToken["x-freepi-cost-exp"]).toBeUndefined();
  });
});
