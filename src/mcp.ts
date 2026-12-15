import { Hono } from "hono";
import { chatSchema } from "./api/chat-schema";
import { guardRouterHop, type RouterHop } from "./api/hop";
import { apiKeyRateLimitPerMinute, checkFixedWindow } from "./rate-limit";
import { BodyLimitError, readJson } from "./api/json";
import { routeChat, type RouteChatMeta } from "./router";
import { findRouterKey, listModels } from "./storage";

/**
 * MCP server (stateless streamable HTTP, JSON-RPC 2.0) over the same router
 * keys as /v1/*. Lets MCP clients (Claude Desktop, Cursor, ...) call any
 * Anyrouter model as tools. No server-side sessions: initialize completes
 * in-line and notifications are accepted silently (202).
 */
export const mcp = new Hono<{ Bindings: Env; Variables: { routerKeyId: string | null; tokenName: string; budget: 'warn' | 'block' | null; routerKeyScope: string[] | null; routerHop: RouterHop } }>();

const MAX_MCP_BYTES = 1024 * 1024;
const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "anyrouter", version: "0.1.0" };

type JsonRpcId = string | number | null;
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function toolText(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

const TOOLS = [
  {
    name: "list_models",
    description: "List every model Anyrouter can route to (combos, auto, and provider-prefixed ids like openrouter/..., freepi/...).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_providers",
    description: "List configured provider accounts (provider, enabled, label) without exposing credentials.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "chat_completion",
    description: "Send a chat prompt to any Anyrouter model (e.g. auto, openrouter/stealth/tinsel-alpha, freepi/particle) and return the assistant reply.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model id from list_models" },
        messages: {
          type: "array",
          description: "OpenAI-style messages: [{role, content}]",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["system", "developer", "user", "assistant", "tool"] },
              content: { type: "string" },
              tool_call_id: { type: "string" },
            },
            required: ["role", "content"],
          },
        },
        temperature: { type: "number", minimum: 0, maximum: 2 },
        max_tokens: { type: "integer", minimum: 1 },
        stream: { type: "boolean", description: "Streaming is not supported over MCP; always false" },
      },
      required: ["model", "messages"],
      additionalProperties: false,
    },
  },
] as const;

async function callChatCompletion(env: Env, meta: RouteChatMeta, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const parsed = chatSchema.safeParse({
    model: args.model,
    messages: args.messages,
    stream: false,
    temperature: args.temperature,
    max_tokens: args.max_tokens,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return toolText(`Invalid chat_completion arguments: ${issue?.path.join(".") || "request"} — ${issue?.message ?? "check fields"}`, true);
  }
  const response = await routeChat(env, parsed.data, signal, crypto.randomUUID(), meta);
  const text = await response.text();
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (!response.ok) {
    const message = (payload as { error?: { message?: string; code?: string } } | null)?.error;
    return toolText(`Model request failed (HTTP ${response.status}${message?.code ? ` ${message.code}` : ""}): ${message?.message ?? text.slice(0, 500)}`, true);
  }
  const record = payload as {
    model?: string;
    choices?: { message?: { content?: string | null; tool_calls?: unknown }; finish_reason?: string }[];
    usage?: unknown;
  };
  const choice = record.choices?.[0];
  const content = choice?.message?.content ?? "";
  return toolText(JSON.stringify({
    model: record.model ?? parsed.data.model,
    finish_reason: choice?.finish_reason ?? null,
    content,
    tool_calls: choice?.message?.tool_calls ?? undefined,
    usage: record.usage ?? undefined,
  }, null, 2));
}

async function handleToolCall(env: Env, meta: RouteChatMeta, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  switch (name) {
    case "list_models": {
      const models = await listModels(env, meta.routerHop, meta.allowedModels);
      const visible = meta.allowedModels ? models.filter((m) => meta.allowedModels!.includes(m.id)) : models;
      return toolText(visible.map((m) => m.id).join("\n") || "(no models configured)");
    }
    case "list_providers": {
      const { results } = await env.DB.prepare(
        "SELECT provider, label, enabled FROM provider_accounts ORDER BY provider, created_at, id",
      ).all<{ provider: string; label: string | null; enabled: number }>();
      return toolText(results.length
        ? results.map((r) => `${r.provider}\t${r.label ?? "(unlabeled)"}\t${r.enabled ? "enabled" : "disabled"}`).join("\n")
        : "(no provider accounts configured)");
    }
    case "chat_completion":
      return callChatCompletion(env, meta, args, signal);
    default:
      return toolText(`Unknown tool: ${name}`, true);
  }
}

mcp.use("*", guardRouterHop);
mcp.use("*", async (c, next) => {
  const key = await findRouterKey(c.env.DB, c.req.header("Authorization"), c.req.header("x-api-key"));
  if (!key) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Missing or invalid router API key" } }, 401, {
      "WWW-Authenticate": 'Bearer realm="anyrouter"',
    });
  }
  c.set("routerKeyId", key.id);
  c.set('tokenName', key.label);
  c.set('budget', key.budget);
  c.set("routerKeyScope", key.allowedModels);
  const verdict = await checkFixedWindow(
    c.env.SEARCH_CACHE,
    `apikey:${key.id}`,
    apiKeyRateLimitPerMinute(c.env),
  );
  if (!verdict.allowed) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Router API key rate limit exceeded" } },
      429,
      { "Retry-After": String(verdict.retryAfterSeconds) },
    );
  }
  await next();
});

mcp.post("/", async (c) => {
  let body: unknown;
  try {
    body = await readJson(c.req.raw.body, MAX_MCP_BYTES);
  } catch (error) {
    if (error instanceof BodyLimitError) {
      return c.json(rpcError(null, -32600, "Request body too large"), 413);
    }
    return c.json(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(rpcError(null, -32600, "Invalid Request: expected a single JSON-RPC object"), 400);
  }
  const request = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id: JsonRpcId = typeof request.id === "string" || typeof request.id === "number" ? request.id : null;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return c.json(rpcError(id, -32600, "Invalid Request"), 400);
  }
  const method = request.method;
  const params = (request.params && typeof request.params === "object" ? request.params : {}) as Record<string, unknown>;

  // Notifications have no id and must not receive a response body.
  if (request.id === undefined) return c.body(null, 202);

  switch (method) {
    case "initialize":
      return c.json(rpcResult(id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      }));
    case "ping":
      return c.json(rpcResult(id, {}));
    case "tools/list":
      return c.json(rpcResult(id, { tools: TOOLS }));
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      if (name === 'chat_completion' && c.var.budget) {
        if (c.var.budget === 'block') return c.json(rpcError(id, -32001, 'Router API key budget reached'), 429);
        c.header('X-AnyRouter-Budget', 'exceeded');
      }
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {}) as Record<string, unknown>;
      const result = await handleToolCall(c.env, {
        routerKeyId: c.var.routerKeyId, tokenName:c.var.tokenName, allowedModels: c.var.routerKeyScope, routerHop: c.var.routerHop,
        waitUntil: (promise) => { try { c.executionCtx.waitUntil(promise); } catch {} },
      }, name, args, c.req.raw.signal);
      return c.json(rpcResult(id, result));
    }
    default:
      return c.json(rpcError(id, -32601, `Method not found: ${method}`));
  }
});

mcp.get("/", (c) => c.json(rpcError(null, -32600, "Method not allowed: this MCP server is stateless (POST only)"), 405, { Allow: "POST" }));
mcp.delete("/", (c) => c.body(null, 204));
