import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "../src/api/chat-schema";
import { freepi, freePiTurnId, noteFreePiClientVersion } from "../src/providers/freepi";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWT = "unit-freepi-jwt";

function call(messages: ChatRequest["messages"], accountId = "unit-account-a"): ChatRequest {
  return { model: "freepi/particle", messages };
}

function headersOf(messages: ChatRequest["messages"], accountId?: string, apiKey = JWT) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ latest: "0.6.32" })));
  const { headers } = freepi.request(
    { input: call(messages), upstreamModel: "particle", created: 0, accountId },
    apiKey,
  );
  return headers as Record<string, string>;
}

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
    expect(first["x-ad-context"]).toBe("none");
    // /ads/next-only and ad-rendering headers are not completion headers.
    for (const absent of ["x-client-os", "x-client-arch", "x-client-timezone", "x-client-locale",
      "x-ad-layout", "x-gravity-context", "x-freepi-ad-token"]) {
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
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ latest: "0.6.32" })));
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

  it("echoes the learned latest version and this token's cost arm (runs last: mutates module state)", () => {
    noteFreePiClientVersion({ latest: "0.6.33", cost_experiment: { arm: "compact100" } }, JWT);
    const learned = headersOf([user("Hello")]);
    const otherToken = headersOf([user("Hello")], "unit-account-a", "another-jwt");

    expect(learned["x-client-version"]).toBe("0.6.33");
    expect(learned["x-freepi-cost-exp"]).toBe("compact100");
    expect(otherToken["x-freepi-cost-exp"]).toBeUndefined();
  });
});
