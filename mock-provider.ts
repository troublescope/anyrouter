/**
 * Fetch-level mock of every upstream provider URL the Worker can call.
 *
 * Install with installMockFetch() (replaces globalThis.fetch). The Worker code
 * under test calls the real hardcoded provider URLs; the mock intercepts them,
 * answers per provider shape (OpenAI chat / Anthropic messages / Responses /
 * Antigravity envelope), and records calls (url, headers, parsed body).
 *
 * Modes include status errors, response-format retry, slow or dropped streams, and tool calls.
 * Per-request behaviour can be overridden with `plan(call)` (e.g. "first call
 * 429, the rest normal" to exercise fallback deterministically).
 */

export type MockMode = "normal" | "sse" | "401" | "403" | "408" | "413" | "422" | "429" | "500" | "content-blocked" | "model-not-found"
  | "requires-responses" | "slow" | "dropped" | "toolcalls" | "network-error"
  | "unfinished-eof" | "unfinished-done" | "bare-done" | "terminal-eof" | "thinking";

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
const doneFrame = "data: [DONE]\n\n";
const incomplete = (mode: MockMode) => mode === "unfinished-eof" || mode === "unfinished-done";
const publicReasoning = "Check the example.";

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
  if (url.includes("api.pirouter.ai")) return "pirouter";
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
    choices: [{ index: 0, message: {
      role: "assistant", content: "mock hello", ...(mode === "thinking" ? { reasoning: publicReasoning } : {}),
    }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  };
}

function openaiFrames(call: MockCall, mode: MockMode = "normal"): string[] {
  const mk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl_mock",
      object: "chat.completion.chunk",
      created: 1,
      model: call.body?.model ?? "upstream",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const usageFrame = `data: ${JSON.stringify({
    id: "chatcmpl_mock",
    object: "chat.completion.chunk",
    created: 1,
    model: call.body?.model ?? "upstream",
    choices: [],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  })}\n\n`;
  const output = mode === "toolcalls" ? [
    mk({ tool_calls: [{ index: 0, id: "call_mock", type: "function", function: { name: "get_weather", arguments: '{"city":' } }] }),
    mk({ tool_calls: [{ index: 0, function: { arguments: '"Jakarta"}' } }] }),
  ] : [mk({ content: "mock " }), mk({ content: "hello" })];
  return [
    mk({ role: "assistant", content: "" }),
    ...(mode === "thinking" ? [mk({ reasoning: publicReasoning })] : []),
    ...output,
    ...(incomplete(mode) ? [] : [mk({}, mode === "toolcalls" ? "tool_calls" : "stop")]),
    ...(call.body?.stream_options?.include_usage === true ? [usageFrame] : []),
    ...(mode === "unfinished-eof" || mode === "terminal-eof" ? [] : [doneFrame]),
  ];
}

/** Explicit gates let the heartbeat tests control when each idle period ends. */
export function pausedOpenaiStream(call: MockCall) {
  const [first, ...rest] = openaiFrames(call);
  const cancelled = Promise.withResolvers<void>();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; },
    cancel() { cancelled.resolve(); },
  });
  return {
    response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    cancelled: cancelled.promise,
    sendFirst: () => source.enqueue(encoder.encode(first!)),
    finish() {
      source.enqueue(encoder.encode(rest.join("")));
      source.close();
    },
    drop() { source.error(new Error("socket dropped")); },
  };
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
    content: [
      ...(mode === "thinking" ? [
        { type: "thinking", thinking: publicReasoning, signature: "private-signature" },
        { type: "redacted_thinking", data: "private-thinking" },
      ] : []),
      { type: "text", text: "mock hello" },
    ],
    stop_reason: "end_turn",
    usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 },
  };
}

function anthropicFrames(mode: MockMode = "normal"): string[] {
  const ev = (type: string, data: object) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
  const start = (index: number, content_block: object) => ev("content_block_start", { index, content_block });
  const delta = (index: number, change: object) => ev("content_block_delta", { index, delta: change });
  const stop = (index: number) => ev("content_block_stop", { index });
  const frames = [ev("message_start", {
    message: {
      id: "msg_mock", type: "message", role: "assistant", model: "upstream-claude", content: [], stop_reason: null,
      usage: { input_tokens: 11, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    },
  })];
  if (mode === "thinking") {
    frames.push(
      start(1, { type: "thinking", thinking: "Check " }),
      delta(1, { type: "thinking_delta", thinking: "the example." }),
      delta(1, { type: "signature_delta", signature: "private-signature" }),
      stop(1), start(2, { type: "redacted_thinking", data: "private-thinking" }), stop(2),
    );
  }
  frames.push(start(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "mock hello" }), stop(0));
  if (mode === "toolcalls") {
    frames.push(
      start(1, { type: "tool_use", id: "toolu_a", name: "lookup", input: {} }),
      start(2, { type: "tool_use", id: "toolu_b", name: "lookup", input: {} }),
      delta(1, { type: "input_json_delta", partial_json: '{"value":' }),
      delta(2, { type: "input_json_delta", partial_json: '{"value":' }),
      delta(1, { type: "input_json_delta", partial_json: '"a"}' }), stop(1),
      delta(2, { type: "input_json_delta", partial_json: '"b"}' }), stop(2),
    );
  }
  frames.push(
    ev("message_delta", { delta: { stop_reason: mode === "toolcalls" ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } }),
    ev("message_delta", { delta: {}, usage: { output_tokens: 7 } }),
  );
  if (!incomplete(mode)) frames.push(ev("message_stop", {}));
  if (mode === "unfinished-done") frames.push(doneFrame);
  return frames;
}

function responsesFrames(mode: MockMode): string[] {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const frames = [ev("response.created", { response: { id: "resp_mock" } })];
  if (mode === "thinking") {
    frames.push(
      ev("response.reasoning_summary_text.delta", { delta: "Check " }),
      ev("response.reasoning_text.delta", { delta: "the example." }),
    );
  }
  if (mode === "toolcalls") {
    const add = (output_index: number, id: string, call_id: string) => ev("response.output_item.added", {
      output_index, item: { type: "function_call", id, call_id, name: "lookup", arguments: "" },
    });
    const args = (ref: object, delta: string) => ev("response.function_call_arguments.delta", { ...ref, delta });
    frames.push(
      add(2, "fc_a", "call_a"), add(5, "fc_b", "call_b"),
      args({ item_id: "fc_a" }, '{"value":'), args({ output_index: 5 }, '{"value":'),
      args({ output_index: 2 }, '"a"}'), args({ item_id: "fc_b" }, '"b"}'),
    );
  } else {
    frames.push(ev("response.output_text.delta", { delta: "mock hello" }));
  }
  if (!incomplete(mode)) {
    frames.push(ev("response.completed", { response: { id: "resp_mock", usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } }));
  }
  if (mode === "unfinished-done") frames.push(doneFrame);
  return frames;
}

function antigravityFrames(mode: MockMode): string[] {
  const data = (response: object) => `data: ${JSON.stringify({ response })}\n\n`;
  const chunk = (parts: object[], finishReason?: string) => data({ candidates: [{ content: { parts }, finishReason }] });
  const tool = (ref: object, args: string | object) => ({ functionCall: { name: "lookup", ...ref, args } });
  const frames = mode === "toolcalls" ? [
    chunk([tool({ id: "call_a" }, '{"value":')]),
    chunk([tool({ index: 5 }, '{"value":'), tool({ name: "legacy" }, '{"value":')]),
    chunk([tool({ id: "call_a" }, '"a"}')]),
    chunk([tool({ name: "legacy" }, '"c"}'), tool({ index: 5 }, '"b"}')]),
    chunk([tool({}, {}), tool({}, {})]),
  ] : incomplete(mode) ? [chunk([tool({ id: "call_a" }, {})])] : [chunk([{ text: "mock hello" }])];
  if (!incomplete(mode)) frames.push(chunk([], "STOP"));
  frames.push(data({ usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 } }));
  if (mode === "unfinished-done") frames.push(doneFrame);
  return frames;
}

export class MockProvider {
  mode: MockMode = "normal";
  plan: ((call: MockCall) => MockMode | Response | null | Promise<MockMode | Response | null>) | null = null;
  calls: MockCall[] = [];
  catalogs = new Map<string, object>();

  reset(mode: MockMode = "normal"): void {
    this.calls = [];
    this.mode = mode;
    this.plan = null;
    this.catalogs.clear();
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
      const catalog = this.catalogs.get(call.provider);
      if (catalog) return Response.json(catalog);
      if (call.provider === "freepi") return Response.json({ latest: "0.6.32" });
      if (call.provider === "antigravity") return Response.json({ models: [{ id: "mock-antigravity" }] });
      const id = call.provider === "anthropic" ? "upstream-claude" : "upstream-openai";
      return Response.json({ data: [{ id }] });
    }
    if (call.provider === "unknown") throw new Error(`Unexpected outbound fetch: ${url}`);

    const mode = (await this.plan?.(call)) ?? this.mode;
    if (mode instanceof Response) return mode;
    const signal: AbortSignal | undefined = init?.signal;

    switch (mode) {
      case "429":
        return new Response("do-not-expose-429", {
          status: 429,
          headers: { "Retry-After": "45", "Content-Type": "text/plain" },
        });
      case "content-blocked":
        return Response.json({ error: { code: "content-blocked", message: "raw-upstream-secret" } }, { status: 400 });
      case "model-not-found":
        return Response.json({ error: { code: "model_not_found", message: "raw-upstream-secret" } }, { status: 404 });
      case "network-error":
        throw new TypeError("raw-upstream-secret");
      case "401":
      case "403":
      case "408":
      case "413":
      case "422":
      case "500":
        return new Response("raw-upstream-secret", {
          status: Number(mode),
          headers: { "Content-Type": "text/plain" },
        });
      case "requires-responses":
        return Response.json({ error: { message: "Use /v1/responses" } }, { status: 400 });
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
        output: [
          ...(mode === "thinking" ? [{ type: "reasoning", summary: [{ type: "summary_text", text: publicReasoning }], encrypted_content: "private-thinking" }] : []),
          { type: "message", content: [{ type: "output_text", text: "mock hello" }] },
        ],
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
    if (mode === "bare-done") return sseResponse([doneFrame]);
    if (call.provider === "anthropic") return sseResponse(anthropicFrames(mode));
    if (call.provider === "agentrouter" && call.url.endsWith("/responses")) return sseResponse(responsesFrames(mode));
    if (call.provider === "antigravity") return sseResponse(antigravityFrames(mode));
    return sseResponse(openaiFrames(call, mode));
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
