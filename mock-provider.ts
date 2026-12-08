/**
 * Fetch-level mock of every upstream provider URL the Worker can call.
 *
 * Install with installMockFetch() (replaces globalThis.fetch). The Worker code
 * under test calls the real hardcoded provider URLs; the mock intercepts them,
 * answers per provider shape (OpenAI chat / Anthropic messages / Responses /
 * Antigravity envelope), and records calls (url, headers, parsed body).
 *
 * Modes: normal | sse | 429 | 500 | slow | dropped | toolcalls
 * Per-request behaviour can be overridden with `plan(call)` (e.g. "first call
 * 429, the rest normal" to exercise fallback deterministically).
 */

export type MockMode = "normal" | "sse" | "429" | "500" | "slow" | "dropped" | "toolcalls";

export interface MockCall {
  url: string;
  provider: string;
  method: string;
  headers: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  stream: boolean;
}

const encoder = new TextEncoder();

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sseResponse(frames: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

function droppedResponse(firstFrames: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of firstFrames) controller.enqueue(encoder.encode(frame));
      // Socket dies mid-stream: no finish_reason, no [DONE].
      setTimeout(() => controller.error(new Error("socket dropped")), 10);
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

function providerOf(url: string): string {
  if (url.includes("api.anthropic.com")) return "anthropic";
  if (url.includes("agentrouter.org")) return "agentrouter";
  if (url.includes("api.freepi.ai")) return "freepi";
  if (url.includes("daily-cloudcode-pa.googleapis.com")) return "antigravity";
  if (url.includes("api.firecrawl.dev")) return "firecrawl";
  if (url.includes("api.openai.com")) return "openai";
  if (url.includes("openrouter.ai")) return "openrouter";
  return "unknown";
}

function openaiJson(call: MockCall, mode: MockMode): object {
  if (mode === "toolcalls") {
    return {
      id: "chatcmpl_mock",
      object: "chat.completion",
      created: 1,
      model: call.body?.model ?? "upstream",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_mock",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Jakarta"}' },
          }],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    };
  }
  return {
    id: "chatcmpl_mock",
    object: "chat.completion",
    created: 1,
    model: call.body?.model ?? "upstream",
    choices: [{ index: 0, message: { role: "assistant", content: "mock hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  };
}

function openaiFrames(call: MockCall): string[] {
  const mk = (delta: object, finish: string | null = null, usage?: object) =>
    `data: ${JSON.stringify({
      id: "chatcmpl_mock",
      object: "chat.completion.chunk",
      created: 1,
      model: call.body?.model ?? "upstream",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  const usageFrame = `data: ${JSON.stringify({
    id: "chatcmpl_mock",
    object: "chat.completion.chunk",
    created: 1,
    model: call.body?.model ?? "upstream",
    choices: [],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  })}\n\n`;
  return [
    mk({ role: "assistant", content: "" }),
    mk({ content: "mock " }),
    mk({ content: "hello" }),
    mk({}, "stop"),
    usageFrame,
    "data: [DONE]\n\n",
  ];
}

function anthropicJson(mode: MockMode): object {
  if (mode === "toolcalls") {
    return {
      id: "msg_mock",
      type: "message",
      role: "assistant",
      model: "upstream-claude",
      content: [{ type: "tool_use", id: "toolu_mock", name: "get_weather", input: { city: "Jakarta" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 11, output_tokens: 7 },
    };
  }
  return {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: "upstream-claude",
    content: [{ type: "text", text: "mock hello" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 },
  };
}

function anthropicFrames(): string[] {
  const ev = (type: string, data: object) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
  return [
    ev("message_start", {
      message: {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model: "upstream-claude",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 },
      },
    }),
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "mock hello" } }),
    ev("content_block_stop", { index: 0 }),
    ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }),
    ev("message_stop", {}),
  ];
}

export class MockProvider {
  mode: MockMode = "normal";
  plan: ((call: MockCall) => MockMode | null) | null = null;
  calls: MockCall[] = [];

  reset(mode: MockMode = "normal"): void {
    this.calls = [];
    this.mode = mode;
    this.plan = null;
  }

  setMode(mode: MockMode): void {
    this.mode = mode;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async fetch(input: any, init: any = {}): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? input);
    const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    try {
      for (const [k, v] of new Headers(init?.headers ?? input?.headers).entries()) headers[k] = v;
    } catch { /* ignore */ }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let body: any = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: MockCall = {
      url,
      provider: providerOf(url),
      method,
      headers,
      body,
      stream: Boolean(body?.stream) || url.includes("streamGenerateContent"),
    };
    this.calls.push(call);

    // --- catalog / models endpoints -------------------------------------
    if (url.includes("/models") || url.includes("fetchAvailableModels") || url.includes("/client-version")) {
      if (call.provider === "freepi") return Response.json({ latest: "0.6.32" });
      if (call.provider === "antigravity") return Response.json({ models: [{ id: "mock-antigravity" }] });
      const id = call.provider === "anthropic" ? "upstream-claude" : "upstream-openai";
      return Response.json({ data: [{ id }] });
    }
    if (call.provider === "unknown") throw new Error(`Unexpected outbound fetch: ${url}`);

    const mode = this.plan?.(call) ?? this.mode;
    const signal: AbortSignal | undefined = init?.signal;

    switch (mode) {
      case "429":
        return new Response("do-not-expose-429", {
          status: 429,
          headers: { "Retry-After": "45", "Content-Type": "text/plain" },
        });
      case "500":
        return new Response("raw-upstream-secret", {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        });
      case "slow":
        await sleepAbortable(60_000, signal);
        return this.normal(call, mode);
      case "dropped": {
        if (call.provider === "anthropic") return droppedResponse(anthropicFrames().slice(0, 3));
        return droppedResponse(openaiFrames(call).slice(0, 2));
      }
      case "sse":
        return this.streaming(call);
      default:
        return this.normal(call, mode);
    }
  }

  private normal(call: MockCall, mode: MockMode): Response {
    if (call.stream || mode === "sse") return this.streaming(call, mode);
    if (call.provider === "anthropic") return Response.json(anthropicJson(mode));
    if (call.provider === "agentrouter" && call.url.includes("/responses")) {
      return Response.json({
        id: "resp_mock",
        object: "response",
        created_at: 1,
        output: [{ type: "message", content: [{ type: "output_text", text: "mock hello" }] }],
        usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
      });
    }
    if (call.provider === "antigravity") {
      return Response.json({
        response: {
          candidates: [{
            content: { parts: [{ text: "mock hello" }] },
            finishReason: "STOP",
          }],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
        },
      });
    }
    return Response.json(openaiJson(call, mode));
  }

  private streaming(call: MockCall, mode: MockMode = "sse"): Response {
    if (call.provider === "anthropic") return sseResponse(anthropicFrames());
    if (call.provider === "agentrouter" && call.url.includes("/responses")) {
      const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      return sseResponse([
        ev("response.created", { response: { id: "resp_mock" } }),
        ev("response.output_text.delta", { delta: "mock hello" }),
        ev("response.completed", { response: { id: "resp_mock", usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } }),
      ]);
    }
    if (call.provider === "antigravity") {
      const payload = {
        response: {
          candidates: [{ content: { parts: [{ text: "mock hello" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
        },
      };
      return sseResponse([`data: ${JSON.stringify(payload)}\n\n`, "data: [DONE]\n\n"]);
    }
    void mode;
    return sseResponse(openaiFrames(call));
  }
}

export const mockProvider = new MockProvider();

/** Replace globalThis.fetch with the mock; returns a restore function. */
export function installMockFetch(target: MockProvider = mockProvider): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: unknown) =>
    target.fetch(input, init)) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}
