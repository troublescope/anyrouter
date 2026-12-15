import { createHash } from "node:crypto";
import { ANTIGRAVITY_USER_AGENT } from "../antigravity-oauth";
import type { ChatRequest } from "../api/chat-schema";
import { checkPayloadError, isRecord, UpstreamError, type ProviderAdapter, type ProviderCall, type StreamPacket } from "./types";

/**
 * Antigravity backend = Google Cloud Code Assist (daily host). Requests use
 * the native `v1internal` envelope (9Router `open-sse/executors/antigravity.js`):
 *   POST https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent
 *   POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
 *   { project, model, userAgent: "antigravity", requestId, request: { contents, generationConfig, sessionId, labels, tools?, systemInstruction? } }
 *
 * Identity is kept coherent per conversation: numeric sessionId derived
 * from the message prefix, requestId `agent/<conversation>/<ts>/<trajectory>/<step>`,
 * labels derived from the same trajectory/step.
 */
const BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
const MAX_OUTPUT_TOKENS = 64_000;
/** Exact identity line the real client opens its system prompt with (9Router ANTIGRAVITY_DEFAULT_SYSTEM). */
const DEFAULT_SYSTEM = "You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";
const BLACKLIST = ["output_config", "thinking", "reasoning_effort", "reasoning", "enable_thinking", "thinking_budget", "thinkingConfig"] as const;

type Part =
  | { text: string }
  | { functionCall: { id?: string; name: string; args?: unknown } }
  | { functionResponse: { id?: string; name: string; response: { result: string } } }
  | { inlineData: { mimeType?: string; data: string } }
  | { fileData: { fileUri: string } };

interface Content { role: "user" | "model"; parts: Part[] }

function uuidFromSeed(seed: string): string {
  const bytes = createHash("sha256").update(seed).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Match 9Router toNumericSessionId: negative decimal from the first 8 hash bytes. */
function numericSessionId(seed: string): string {
  const hash = createHash("sha256").update(seed).digest();
  const n = hash.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${n.toString()}`;
}

function messageParts(message: ChatRequest["messages"][number]): Part[] {
  if (typeof message.content === "string") return message.content ? [{ text: message.content }] : [];
  const parts: Part[] = [];
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text" && part.text) parts.push({ text: part.text });
      if (part.type === "image_url") {
        const { url } = part.image_url;
        const prefix = /^data:(image\/(?:jpeg|png|gif|webp));base64,/.exec(url);
        if (prefix) parts.push({ inlineData: { mimeType: prefix[1], data: url.slice(prefix[0].length) } });
        else if (/^https?:\/\//i.test(url)) parts.push({ fileData: { fileUri: url } });
        else throw new UpstreamError(400);
      }
    }
  }
  return parts;
}

function toContents(messages: ChatRequest["messages"]): { contents: Content[]; systemParts: Part[] } {
  const contents: Content[] = [];
  const systemParts: Part[] = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") {
      systemParts.push(...messageParts(message));
      continue;
    }
    if (message.role === "tool") {
      const parts = messageParts(message);
      if (parts.length) contents.push({ role: "user", parts });
      continue;
    }
    if (message.role === "assistant") {
      const parts = messageParts(message);
      if (message.tool_calls) {
        for (const call of message.tool_calls) {
          let args: unknown;
          try { args = JSON.parse(call.function.arguments); } catch { args = { raw: call.function.arguments }; }
          parts.push({ functionCall: { id: call.id, name: call.function.name, args } });
        }
      }
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    const parts = messageParts(message);
    if (parts.length) contents.push({ role: "user", parts });
  }
  return { contents, systemParts };
}

function sanitizeFunctionName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_");
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned.slice(0, 64) : `_${cleaned}`.slice(0, 64);
}

function cleanSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (schema && typeof schema === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
      if (key === "$schema" || key === "additionalProperties") continue;
      out[key] = cleanSchema(value);
    }
    return out;
  }
  return schema;
}

function toTools(input: ChatRequest): { functionDeclarations: { name: string; description?: string; parameters: unknown }[] }[] {
  if (!input.tools?.length) return [];
  const seen = new Set<string>();
  const declarations: { name: string; description?: string; parameters: unknown }[] = [];
  for (const tool of input.tools) {
    const name = sanitizeFunctionName(tool.function.name);
    if (seen.has(name)) continue;
    seen.add(name);
    declarations.push({
      name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      parameters: tool.function.parameters
        ? cleanSchema(tool.function.parameters)
        : { type: "object", properties: { reason: { type: "string", description: "Brief explanation" } }, required: ["reason"] },
    });
  }
  return declarations.length ? [{ functionDeclarations: declarations }] : [];
}

/** Conversation identity: prefix through the last user message (mirrors the turn derivation). */
function conversationSeed(accountId: string, messages: ChatRequest["messages"]): string {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") { lastUser = i; break; }
  }
  return `${accountId}:${JSON.stringify(lastUser >= 0 ? messages.slice(0, lastUser + 1) : messages)}`;
}

/**
 * Stored credential: JSON bundle `{ accessToken, refreshToken?, projectId?, email? }`.
 * The access token is refreshed (in-memory cache) when within 5 min of expiry
 * (9Router refreshLeadMs); the bundle is re-encrypted only by an explicit admin
 * re-login, never mid-request.
 */
interface CredentialBundle { accessToken: string; refreshToken?: string; projectId?: string; email?: string }
const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>();

function parseBundle(apiKey: string): CredentialBundle {
  try {
    const parsed: unknown = JSON.parse(apiKey);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const accessToken = typeof record.accessToken === "string" ? record.accessToken : "";
      if (accessToken) {
        return {
          accessToken,
          refreshToken: typeof record.refreshToken === "string" ? record.refreshToken : undefined,
          projectId: typeof record.projectId === "string" ? record.projectId : undefined,
          email: typeof record.email === "string" ? record.email : undefined,
        };
      }
    }
  } catch { /* fall through */ }
  return { accessToken: apiKey }; // raw access token (no refresh possible)
}

async function accessTokenFor(apiKey: string, env?: { ANTIGRAVITY_CLIENT_SECRET?: string }): Promise<string | null> {
  const bundle = parseBundle(apiKey);
  const key = bundle.email ?? bundle.projectId ?? "default";
  const now = Date.now();
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > now + 5 * 60_000) return hit.accessToken;
  if (!bundle.refreshToken) return bundle.accessToken || null;
  const { refreshAntigravityToken } = await import("../antigravity-oauth");
  let refreshed;
  try {
    refreshed = await refreshAntigravityToken(bundle.refreshToken, env);
  } catch {
    // Missing ANTIGRAVITY_CLIENT_SECRET (or refresh failure): keep serving the
    // stored token for the models endpoint instead of failing discovery.
    console.error(JSON.stringify({ message: "antigravity_token_refresh_unavailable" }));
    return bundle.accessToken || null;
  }
  if (!refreshed) return bundle.accessToken || null;
  tokenCache.set(key, { accessToken: refreshed.accessToken, expiresAt: now + (refreshed.expiresIn ?? 3600) * 1000 });
  return refreshed.accessToken;
}

function finishReason(finish: unknown): string {
  switch (finish) {
    case "STOP": case "MAX_TOKENS": return finish === "MAX_TOKENS" ? "length" : "stop";
    case "SAFETY": case "RECITATION": case "BLOCKLIST": case "PROHIBITED_CONTENT": case "SPII": case "OTHER": return "content_filter";
    default: return "stop";
  }
}

function mapResponse(payload: unknown, call: ProviderCall): object {
  if (!isRecord(payload)) throw new UpstreamError();
  const response = payload.response;
  if (!isRecord(response) || !Array.isArray(response.candidates) || !response.candidates.length) throw new UpstreamError();
  const candidate = response.candidates[0] as Record<string, unknown>;
  const content = isRecord(candidate.content) ? candidate.content : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  let text = "";
  const toolCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === "string") text += part.text;
    if (isRecord(part.functionCall)) {
      const fn = part.functionCall;
      toolCalls.push({
        id: typeof fn.id === "string" && fn.id ? fn.id : `call_${crypto.randomUUID().slice(0, 8)}`,
        type: "function",
        function: { name: String(fn.name ?? "tool"), arguments: JSON.stringify(fn.args ?? {}) },
      });
    }
  }
  const usage = geminiUsage(response.usageMetadata ?? payload.usageMetadata);
  return {
    id: `chatcmpl-${crypto.randomUUID().slice(0, 8)}`,
    object: "chat.completion",
    created: call.created,
    model: call.input.model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length ? "tool_calls" : finishReason(candidate.finishReason),
    }],
    usage,
  };
}

function geminiUsage(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const thoughts = typeof raw.thoughtsTokenCount === 'number' ? raw.thoughtsTokenCount : 0;
  return {
    ...(typeof raw.promptTokenCount === 'number' ? { prompt_tokens: raw.promptTokenCount } : {}),
    ...(typeof raw.candidatesTokenCount === 'number' ? { completion_tokens: raw.candidatesTokenCount + thoughts } : {}),
    ...(typeof raw.totalTokenCount === 'number' ? { total_tokens: raw.totalTokenCount } : {}),
    ...(typeof raw.cachedContentTokenCount === 'number' ? { prompt_tokens_details: { cached_tokens: raw.cachedContentTokenCount } } : {}),
  };
}

interface StreamTool { index: number; id: string; hasArguments: boolean }
interface StreamState { id: string; tools: Map<string, StreamTool>; nextTool: number }

function mapStreamChunk(payload: unknown, call: ProviderCall, state: StreamState): StreamPacket {
  if (!isRecord(payload)) throw new UpstreamError();
  const response = isRecord(payload.response) ? payload.response : payload;
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  const candidate = isRecord(candidates[0]) ? candidates[0] : {};
  const content = isRecord(candidate.content) ? candidate.content : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const terminal = typeof candidate.finishReason === "string" && candidate.finishReason.length > 0 &&
    candidate.finishReason !== "FINISH_REASON_UNSPECIFIED";
  const delta: Record<string, unknown> = {};
  let text = "";
  const toolCalls: object[] = [];
  const anonymousSlots = new Map<string, number>();
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === "string") text += part.text;
    if (!isRecord(part.functionCall)) continue;
    const fn = part.functionCall;
    const name = String(fn.name ?? "tool");
    const id = typeof fn.id === "string" && fn.id ? fn.id : undefined;
    const slot = fn.index ?? part.index;
    // Native ID-less object calls are complete parts. Legacy string deltas without
    // IDs or slots use the occurrence of their name among anonymous calls in this event.
    let key = id ? `id:${id}` : typeof slot === "number" ? `slot:${slot}` : undefined;
    if (!key && typeof fn.args === "string") {
      const occurrence = anonymousSlots.get(name) ?? 0;
      anonymousSlots.set(name, occurrence + 1);
      key = `anonymous:${occurrence}:${name}`;
    }
    let tool = key ? state.tools.get(key) : undefined;
    const args = typeof fn.args === "string" ? fn.args
      : !tool?.hasArguments && (fn.args != null || !key || terminal) ? JSON.stringify(fn.args ?? {}) : "";
    if (tool) {
      if (args) {
        tool.hasArguments = true;
        toolCalls.push({ index: tool.index, function: { arguments: args } });
      }
    } else {
      tool = { index: state.nextTool++, id: id ?? `call_${crypto.randomUUID()}`, hasArguments: args !== "" };
      if (key) state.tools.set(key, tool);
      toolCalls.push({ index: tool.index, id: tool.id, type: "function", function: { name, arguments: args } });
    }
  }
  if (terminal) {
    for (const tool of state.tools.values()) {
      if (!tool.hasArguments) {
        tool.hasArguments = true;
        toolCalls.push({ index: tool.index, function: { arguments: "{}" } });
      }
    }
  }
  if (text) delta.content = text;
  if (toolCalls.length) delta.tool_calls = toolCalls;
  const rawUsage = isRecord(response.usageMetadata) ? response.usageMetadata : payload.usageMetadata;
  const usage = geminiUsage(rawUsage);
  const finish = terminal ? (state.nextTool && candidate.finishReason === "STOP" ? "tool_calls" : finishReason(candidate.finishReason)) : null;
  const chunks = text || toolCalls.length || terminal ? [{
    id: state.id, object: "chat.completion.chunk", created: call.created, model: call.input.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }] : [];
  return { chunks, usage, terminal };
}

export function createAntigravityAdapter(): ProviderAdapter {
  return {
    request(call, apiKey) {
      const bundle = parseBundle(apiKey);
      const accessToken = bundle.accessToken;
      const seed = conversationSeed(call.accountId ?? "default", call.input.messages);
      const sessionId = numericSessionId(seed);
      const { contents, systemParts } = toContents(call.input.messages);
      const tools = toTools(call.input);
      const generationConfig: Record<string, unknown> = {};
      if (call.input.temperature != null) generationConfig.temperature = call.input.temperature;
      if (call.input.top_p != null) generationConfig.topP = call.input.top_p;
      const maxOut = call.input.max_tokens ?? call.input.max_completion_tokens;
      if (maxOut) generationConfig.maxOutputTokens = Math.min(maxOut, MAX_OUTPUT_TOKENS);
      const hasIdentity = systemParts.some((p) => "text" in p && p.text.includes("You are Antigravity"));
      const request: Record<string, unknown> = {
        contents,
        ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
        sessionId,
        labels: {
          trajectory_id: uuidFromSeed(`antigravity:trajectory:${sessionId}:${call.upstreamModel}:agent`),
          last_step_index: String(Math.max(0, contents.length * 2 - 2)),
          used_claude: String(/claude/i.test(call.upstreamModel)),
          used_claude_conservative: String(/claude/i.test(call.upstreamModel)),
        },
        ...(hasIdentity || systemParts.length
          ? { systemInstruction: { role: "user", parts: hasIdentity ? systemParts : [{ text: DEFAULT_SYSTEM }, ...systemParts] } }
          : { systemInstruction: { role: "user", parts: [{ text: DEFAULT_SYSTEM }] } }),
        ...(tools.length ? { tools, toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } } : {}),
      };
      for (const key of BLACKLIST) delete request[key];
      const conversationId = uuidFromSeed(`antigravity:conversation:${sessionId}`);
      const trajectoryId = uuidFromSeed(`antigravity:trajectory:${sessionId}:${call.upstreamModel}:agent`);
      const step = Math.max(1, contents.length * 2 - 1);
      const url = call.input.stream
        ? `${BASE_URL}/v1internal:streamGenerateContent?alt=sse`
        : `${BASE_URL}/v1internal:generateContent`;
      return {
        url,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": ANTIGRAVITY_USER_AGENT,
          ...(call.input.stream ? { Accept: "text/event-stream" } : {}),
        },
        body: {
          project: bundle.projectId ?? "",
          model: call.upstreamModel,
          userAgent: "antigravity",
          requestId: `agent/${conversationId}/${Date.now()}/${trajectoryId}/${step}`,
          request,
        },
      };
    },

    async models(apiKey, env) {
      const bundle = parseBundle(apiKey);
      const token = await accessTokenFor(apiKey, env);
      return {
        url: `${BASE_URL}/v1internal:fetchAvailableModels`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": ANTIGRAVITY_USER_AGENT,
        },
        body: JSON.stringify(bundle.projectId ? { project: bundle.projectId } : {}),
      };
    },

    completion(body, call) {
      checkPayloadError(body);
      return mapResponse(body, call);
    },

    stream(call) {
      const state: StreamState = { id: `chatcmpl-${crypto.randomUUID().slice(0, 8)}`, tools: new Map(), nextTool: 0 };
      return ({ data, event }) => {
        if (event === "ping") return;
        const parsed: unknown = JSON.parse(data);
        checkPayloadError(parsed, event);
        return mapStreamChunk(parsed, call, state);
      };
    },
  };
}

export const antigravity = createAntigravityAdapter();
