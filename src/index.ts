import { Hono, type Context } from "hono";
import type { ZodType } from "zod";
import { cors } from "hono/cors";
import { protectAdmin } from "./admin/access";
import { admin } from "./admin/routes";
import { chatSchema } from "./api/chat-schema";
import { anthropicErrorResponse, errorForPath, errorResponse } from "./api/errors";
import { countTokensSchema, estimateInputTokens, messagesSchema, messagesToChat, nativeMessagesRequest } from "./api/messages-input";
import { messagesOutput } from "./api/messages-output";
import { responsesSchema, responsesToChat, responsesOutput } from "./api/responses";
import { guardRouterHop, type RouterHop } from "./api/hop";
import { BodyLimitError, readJson } from "./api/json";
import { FirecrawlError, firecrawlFetch, hasFirecrawlKey, webfetchSchema } from "./firecrawl";
import { acquireLargeSlot, holdUntilStreamEnds, isLargeRequest, releaseLargeSlot, requestSizeBucket } from "./large-request";
import { renderWebFetchSkill } from "./skills/webfetch";
import type { FirecrawlEnv } from "./firecrawl";
import { mcp } from "./mcp";
import { apiKeyRateLimitPerMinute, checkFixedWindow } from "./rate-limit";
import { routeChat, type RouteChatMeta } from "./router";
import { findRouterKey, listModels } from "./storage";
import { bumpCounter, bumpSizeBucket } from "./usage";

export { AccountCooldown } from "./account-cooldown";

const MAX_CHAT_BYTES = 1024 * 1024;
type GatewayEnv = { Bindings: Env; Variables: { requestId: string; routerKeyId: string | null; routerHop: RouterHop } };
const app = new Hono<GatewayEnv>();

function routingMeta(c: Context<GatewayEnv>): RouteChatMeta {
  return {
    routerKeyId: c.var.routerKeyId ?? null,
    routerHop: c.var.routerHop,
    noCompress: c.req.header("x-anyrouter-no-compress") === "1",
    waitUntil(promise) { try { c.executionCtx.waitUntil(promise); } catch {} },
  };
}

async function parseCodingRequest<T>(request: Request, schema: ZodType<T>, respond: typeof errorResponse): Promise<T | Response> {
  let body: unknown;
  try {
    body = await readJson(request.body, MAX_CHAT_BYTES);
  } catch (error) {
    if (error instanceof BodyLimitError) return respond(413, "body_too_large", "Maximum request body is 1 MiB");
    return respond(400, "invalid_json", "Expected a valid JSON request body");
  }
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  return respond(400, "invalid_request", issue?.message ?? "Invalid request", { param: issue?.path.map(String).join(".") || null });
}

app.use("*", async (c, next) => {
  const requestId = crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Request-Id", requestId);
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
});

app.use("/v1/*", cors({
  origin: (origin, c) => {
    const configured = (c.env as Env).CORS_ALLOWED_ORIGINS?.trim() ?? "*";
    if (configured === "*") return "*";
    return origin && configured.split(",").some((allowed) => allowed.trim() === origin) ? origin : null;
  },
  allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
  allowHeaders: ["authorization", "x-api-key", "content-type", "anthropic-version", "anthropic-beta", "x-anyrouter-no-compress"],
  exposeHeaders: ["x-anyrouter-saved-tokens"],
  maxAge: 600,
}));
app.use("/v1/*", guardRouterHop);

app.use("/v1/*", async (c, next) => {
  const keyId = await findRouterKey(c.env.DB, c.req.header("Authorization"), c.req.header("x-api-key"));
  if (!keyId) {
    return errorForPath(c.req.path)(401, "invalid_api_key", "Missing or invalid router API key", {
      headers: { "WWW-Authenticate": 'Bearer realm="anyrouter"' },
    });
  }
  c.set("routerKeyId", keyId);
  if (c.req.method === "POST" && Number(c.req.header("content-length")) > MAX_CHAT_BYTES) {
    return errorForPath(c.req.path)(413, "body_too_large", "Maximum request body is 1 MiB");
  }
  const verdict = await checkFixedWindow(
    c.env.SEARCH_CACHE,
    `apikey:${keyId}`,
    apiKeyRateLimitPerMinute(c.env),
  );
  if (!verdict.allowed) {
    return errorForPath(c.req.path)(429, "rate_limit_exceeded", "Router API key rate limit exceeded", {
      headers: { "Retry-After": String(verdict.retryAfterSeconds) },
    });
  }
  await next();
});

app.use("/v1/*", async (c, next) => {
  const request = c.req.raw;
  if (request.method !== "POST") return next();
  bumpSizeBucket(requestSizeBucket(request));
  if (!isLargeRequest(request)) return next();
  const { signal } = request;
  const granted = await acquireLargeSlot(c.env, signal);
  if (signal.aborted) {
    if (granted) releaseLargeSlot();
    return errorForPath(c.req.path)(499, "client_disconnected", "Client closed the request");
  }
  if (!granted) {
    bumpCounter("rejected_busy");
    return errorForPath(c.req.path)(503, "server_busy", "Server is busy handling large requests; retry shortly", {
      headers: { "Retry-After": "1" },
    });
  }
  bumpCounter("large_requests");
  let released = false;
  let streaming = false;
  const release = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", release);
    releaseLargeSlot();
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    await next();
    if (c.res.body && c.res.headers.get("content-type")?.includes("text/event-stream")) {
      c.res = holdUntilStreamEnds(c.res, signal, release);
      streaming = true;
    }
  } finally {
    if (!streaming) release();
  }
});

app.get("/v1/models", async (c) => c.json({ object: "list", data: await listModels(c.env, c.var.routerHop) }));

app.post("/v1/chat/completions", async (c) => {
  let body: unknown;
  try {
    body = await readJson(c.req.raw.body, MAX_CHAT_BYTES);
  } catch (error) {
    if (error instanceof BodyLimitError) return errorResponse(413, "body_too_large", "Maximum request body is 1 MiB");
    return errorResponse(400, "invalid_json", "Expected a valid JSON request body");
  }
  const result = chatSchema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    return errorResponse(400, "invalid_request", issue?.message ?? "Invalid request", {
      param: issue?.path.map(String).join(".") || null,
    });
  }
  if (result.data.search === "native") {
    return errorResponse(400, "unsupported_parameter", "Native search is not available yet; use search=auto or search=off", { param: "search" });
  }
  if (result.data.search === "auto") {
    if (result.data.stream) {
      return errorResponse(400, "unsupported_parameter", "Streaming with search=auto is not yet supported; use stream=false", { param: "stream" });
    }
    if (!await hasFirecrawlKey(c.env as FirecrawlEnv)) {
      return errorResponse(503, "firecrawl_not_configured", "Configure Firecrawl API key in the admin dashboard before using search=auto");
    }
  }
  return routeChat(c.env, result.data, c.req.raw.signal, c.var.requestId, routingMeta(c));
});

app.post("/v1/messages", async (c) => {
  const input = await parseCodingRequest(c.req.raw, messagesSchema, anthropicErrorResponse);
  if (input instanceof Response) return input;
  return routeChat(c.env, messagesToChat(input), c.req.raw.signal, c.var.requestId, {
    ...routingMeta(c), output: messagesOutput,
    nativeMessages: nativeMessagesRequest(input, c.req.header("anthropic-beta")),
  });
});

app.post("/v1/messages/count_tokens", async (c) => {
  const input = await parseCodingRequest(c.req.raw, countTokensSchema, anthropicErrorResponse);
  if (input instanceof Response) return input;
  return c.json({ input_tokens: estimateInputTokens(input) });
});

app.post("/v1/responses", async (c) => {
  const input = await parseCodingRequest(c.req.raw, responsesSchema, errorResponse);
  if (input instanceof Response) return input;
  const chat = responsesToChat(input);
  if (!chat.messages.length) return errorResponse(400, "invalid_request", "Provide a message or tool item in input", { param: "input" });
  return routeChat(c.env, chat, c.req.raw.signal, c.var.requestId, { ...routingMeta(c), output: responsesOutput });
});

app.post("/v1/webfetch", async (c) => {
  let body: unknown;
  try {
    body = await readJson(c.req.raw.body, MAX_CHAT_BYTES);
  } catch (error) {
    if (error instanceof BodyLimitError) return errorResponse(413, "body_too_large", "Maximum request body is 1 MiB");
    return errorResponse(400, "invalid_json", "Expected a valid JSON request body");
  }
  const result = webfetchSchema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    return errorResponse(400, "invalid_request", issue?.message ?? "Invalid webfetch request", {
      param: issue?.path.map(String).join(".") || null,
    });
  }
  try {
    return c.json(await firecrawlFetch(c.env as FirecrawlEnv, result.data, c.req.raw.signal));
  } catch (error) {
    if (error instanceof FirecrawlError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(502, "firecrawl_upstream_error", "Firecrawl webfetch failed");
  }
});

app.get("/skills/anyrouter-webfetch/SKILL.md", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.text(renderWebFetchSkill(origin), 200, { "Content-Type": "text/markdown; charset=utf-8" });
});

app.get("/admin/", protectAdmin, (c) => c.redirect("/admin", 308));
app.route("/mcp", mcp);
app.route("/admin", admin);

app.notFound((c) => errorForPath(c.req.path)(404, "not_found", "Route not found"));
app.onError((_error, c) => {
  console.error(JSON.stringify({ message: "unhandled_request_error", request_id: c.var.requestId }));
  return errorForPath(c.req.path)(500, "internal_error", "Unexpected router error");
});

export default app;
