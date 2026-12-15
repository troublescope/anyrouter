import { Hono, type Context, type Next } from "hono";
import { z, type ZodType } from "zod";
import { cors } from "hono/cors";
import { protectAdmin } from "./admin/access";
import { admin } from "./admin/routes";
import { chatSchema } from "./api/chat-schema";
import { anthropicErrorResponse, errorForPath, errorResponse, geminiErrorResponse } from "./api/errors";
import { estimateGeminiTokens, geminiSchema, geminiToChat } from "./api/gemini-input";
import { geminiOutput } from "./api/gemini-output";
import { countTokensSchema, estimateInputTokens, messagesSchema, messagesToChat, nativeMessagesRequest } from "./api/messages-input";
import { messagesOutput } from "./api/messages-output";
import { responsesSchema, responsesToChat, responsesOutput } from "./api/responses";
import { guardRouterHop, type RouterHop } from "./api/hop";
import { BodyLimitError, readJson } from "./api/json";
import { FirecrawlError, firecrawlFetch, hasFirecrawlKey, webfetchSchema } from "./firecrawl";
import { routePassthrough } from "./passthrough";
import { acquireLargeSlot, holdUntilStreamEnds, isLargeRequest, releaseLargeSlot, requestSizeBucket } from "./large-request";
import { renderWebFetchSkill } from "./skills/webfetch";
import type { FirecrawlEnv } from "./firecrawl";
import { mcp } from "./mcp";
import { apiKeyRateLimitPerMinute, checkFixedWindow } from "./rate-limit";
import { routeChat, type RouteChatMeta } from "./router";
import { autoSyncPrices } from './pricing';
import { findRouterKey, listModels } from "./storage";
import { refreshCatalogBatch } from "./catalog";
import { bumpCounter, bumpSizeBucket, enqueueUsageLog } from "./usage";

export { AccountCooldown } from "./account-cooldown";

// Cron: refresh one enabled provider account's catalog per invocation
// (rotation by stable per-account random phase) — small batches stay well
// inside free-plan CPU/subrequest limits; KV serves everything between runs.
async function scheduledCatalogRefresh(env: Env, ctx: ExecutionContext): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id, provider FROM provider_accounts WHERE enabled = 1 ORDER BY id")
    .all<{ id: string; provider: string }>().catch(() => ({ results: [] }));
  if (!results.length) return;
  // Rotate one account per cron tick so all accounts refresh every N ticks.
  const epoch = Math.floor(Date.now() / (5 * 60 * 1000)); // matches the 5-minute cron
  const account = results[epoch % results.length]!;
  ctx.waitUntil(refreshCatalogBatch(env, account.id, account.provider));
}

const MAX_CHAT_BYTES = 1024 * 1024;
type GatewayEnv = { Bindings: Env; Variables: { rejection?:string; requestId: string; routerKeyId: string | null; tokenName?: string; routerKeyScope: string[] | null; routerHop: RouterHop } };
const app = new Hono<GatewayEnv>();

function routingMeta(c: Context<GatewayEnv>): RouteChatMeta {
  let ctx: Pick<ExecutionContext, "waitUntil"> | undefined;
  try { ctx = c.executionCtx; } catch { /* Direct app.fetch without a runtime context. */ }
  return {
    routerKeyId: c.var.routerKeyId ?? null,
    tokenName: c.var.tokenName,
    allowedModels: c.var.routerKeyScope ?? null,
    routerHop: c.var.routerHop,
    noCompress: c.req.header("x-anyrouter-no-compress") === "1",
    waitUntil(promise) { ctx?.waitUntil(promise); },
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

const v1Cors = cors({
  origin: (origin, c) => {
    const configured = (c.env as Env).CORS_ALLOWED_ORIGINS?.trim() ?? "*";
    if (configured === "*") return "*";
    return origin && configured.split(",").some((allowed) => allowed.trim() === origin) ? origin : null;
  },
  allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
  allowHeaders: ["authorization", "x-api-key", "content-type", "anthropic-version", "anthropic-beta", "x-anyrouter-no-compress", "x-goog-api-key"],
  exposeHeaders: ["x-anyrouter-saved-tokens", "x-anyrouter-budget"],
  maxAge: 600,
});
app.use("/v1/*", v1Cors);
app.use("/v1beta/*", v1Cors);
// Preserve the internal code even for protocols that omit it from the response.
function reject(c:Context<GatewayEnv>):typeof errorResponse {
  return (status,code,message,options) => {
    c.set('rejection',code);
    return errorForPath(c.req.path)(status,code,message,options);
  };
}
const logRejection = async (c:Context<GatewayEnv>,next:Next) => {
  const start = Date.now();
  await next();
  const errorCode = c.var.rejection;
  if (c.req.method !== 'POST' || !errorCode) return;
  const httpStatus = c.res.status;
  enqueueUsageLog(c.env.DB, {requestId:c.var.requestId,routerKeyId:c.var.routerKeyId ?? null,tokenName:c.var.tokenName,requestedModel:'—',
    attempts:[],accountId:null,provider:null,upstreamModel:null,httpStatus,errorCode,streamed:false,
    latencyMs:Date.now()-start,promptTokens:null,completionTokens:null,cachedTokens:null,costUsdMicros:null},routingMeta(c).waitUntil);
};
app.use('/v1/*',logRejection);
app.use('/v1beta/*',logRejection);
app.use("/v1/*", guardRouterHop);
app.use("/v1beta/*", guardRouterHop);

const v1Auth = async (c: Context<GatewayEnv>, next: Next) => {
  const key = await findRouterKey(
    c.env.DB,
    c.req.header("Authorization"),
    c.req.header("x-api-key") ?? c.req.header("x-goog-api-key") ?? c.req.query("key"),
  );
  if (!key) {
    return reject(c)(401, "invalid_api_key", "Missing or invalid router API key", {
      headers: { "WWW-Authenticate": 'Bearer realm="anyrouter"' },
    });
  }
  c.set("routerKeyId", key.id);
  c.set('tokenName', key.label);
  if (key.budget && c.req.method === 'POST') {
    if (key.budget === 'block') return reject(c)(429, 'budget_exceeded', 'Router API key budget reached');
    c.header('X-AnyRouter-Budget', 'exceeded');
  }
  c.set("routerKeyScope", key.allowedModels);
  if (c.req.method === "POST" && Number(c.req.header("content-length")) > MAX_CHAT_BYTES) {
    return reject(c)(413, "body_too_large", "Maximum request body is 1 MiB");
  }
  const verdict = await checkFixedWindow(
    c.env.SEARCH_CACHE,
    `apikey:${key.id}`,
    apiKeyRateLimitPerMinute(c.env),
  );
  if (!verdict.allowed) {
    return reject(c)(429, "rate_limit_exceeded", "Router API key rate limit exceeded", {
      headers: { "Retry-After": String(verdict.retryAfterSeconds) },
    });
  }
  await next();
};
app.use("/v1/*", v1Auth);
app.use("/v1beta/*", v1Auth);

const v1LargeSlot = async (c: Context<GatewayEnv>, next: Next) => {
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
    return reject(c)(503, "server_busy", "Server is busy handling large requests; retry shortly", {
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
};
app.use("/v1/*", v1LargeSlot);
app.use("/v1beta/*", v1LargeSlot);

app.get("/v1/models", async (c) => {
  const scope = c.var.routerKeyScope;
  let models = await listModels(c.env, c.var.routerHop, scope);
  const { tier, vision, tools, kind, sort } = c.req.query();
  if (tier) models = models.filter((m) => m.tier === tier);
  if (vision === "true") models = models.filter((m) => m.capabilities?.vision === true);
  if (tools === "true") models = models.filter((m) => m.capabilities?.tools === true);
  if (kind) models = models.filter((m) => m.kind === kind);
  if (sort === "context") models = [...models].sort((a, b) => (b.context_length ?? 0) - (a.context_length ?? 0) || a.id.localeCompare(b.id));
  else if (sort === "name") models = [...models].sort((a, b) => a.id.localeCompare(b.id));
  else models = [...models].sort((a, b) =>
    (a.tier === "free" ? 0 : 1) - (b.tier === "free" ? 0 : 1) ||
    (b.context_length ?? 0) - (a.context_length ?? 0) || a.id.localeCompare(b.id));
  return c.json({ object: "list", data: scope ? models.filter((m) => scope.includes(m.id)) : models });
});

app.post("/v1/chat/completions", async (c) => {
  const errorResponse = reject(c);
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
  const input = await parseCodingRequest(c.req.raw, messagesSchema, reject(c));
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
  const input = await parseCodingRequest(c.req.raw, responsesSchema, reject(c));
  if (input instanceof Response) return input;
  const chat = responsesToChat(input);
  if (!chat.messages.length) return reject(c)(400, "invalid_request", "Provide a message or tool item in input", { param: "input" });
  return routeChat(c.env, chat, c.req.raw.signal, c.var.requestId, { ...routingMeta(c), output: responsesOutput });
});

// Gemini native surface: /v1/models/{model}:generateContent (+v1beta). The
// model and action share one path segment, split on the last ":".
async function handleGemini(c: Context<GatewayEnv>, rawParam: string) {
  const geminiErrorResponse = reject(c);
  const separator = rawParam.lastIndexOf(":");
  if (separator <= 0) return geminiErrorResponse(404, "not_found", "Unknown Gemini model action");
  const model = rawParam.slice(0, separator);
  const action = rawParam.slice(separator + 1);
  if (action !== "generateContent" && action !== "streamGenerateContent" && action !== "countTokens") {
    return geminiErrorResponse(404, "not_found", `Unknown action ${action}`);
  }
  const input = await parseCodingRequest(c.req.raw, geminiSchema, geminiErrorResponse);
  if (input instanceof Response) return input;
  if (action === "countTokens") return c.json({ totalTokens: estimateGeminiTokens(input) });
  let chat;
  try {
    chat = geminiToChat(input, model);
  } catch (error) {
    return geminiErrorResponse(400, "invalid_request", error instanceof Error ? error.message : "Invalid Gemini request");
  }
  if (!chat.messages.length) return geminiErrorResponse(400, "invalid_request", "Provide at least one content turn", { param: "contents" });
  if (action === "streamGenerateContent") {
    if (c.req.query("alt") !== "sse") {
      return geminiErrorResponse(400, "invalid_request", "streamGenerateContent requires ?alt=sse on this gateway", { param: "alt" });
    }
    chat = { ...chat, stream: true };
  }
  return routeChat(c.env, chat, c.req.raw.signal, c.var.requestId, { ...routingMeta(c), output: geminiOutput });
}

app.post("/v1/models/:modelAction", (c) => handleGemini(c, c.req.param("modelAction")));
app.post("/v1beta/models/:modelAction", (c) => handleGemini(c, c.req.param("modelAction")));

async function geminiModelList(c: Context<GatewayEnv>) {
  const scope = c.var.routerKeyScope;
  const all = await listModels(c.env, c.var.routerHop, scope);
  const models = scope ? all.filter((m) => scope.includes(m.id)) : all;
  return c.json({
    models: models.map((m) => ({
      name: `models/${m.id}`,
      displayName: m.id,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
    })),
    nextPageToken: null,
  });
}

async function geminiModelInfo(c: Context<GatewayEnv>) {
  const modelId = (c.req.param("modelId") ?? "").replace(/^models\//, "");
  const scope = c.var.routerKeyScope;
  if (scope && !scope.includes(modelId)) return geminiErrorResponse(404, "not_found", `Model ${modelId} not found`);
  const models = await listModels(c.env, c.var.routerHop, [modelId]);
  const found = models.find((m) => m.id === modelId);
  if (!found) return geminiErrorResponse(404, "not_found", `Model ${modelId} not found`);
  return c.json({
    name: `models/${found.id}`,
    displayName: found.id,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
  });
}

app.get("/v1beta/models", geminiModelList);
app.get("/v1/models/:modelId", geminiModelInfo);
app.get("/v1beta/models/:modelId", geminiModelInfo);

const embeddingsSchema = z.looseObject({
  model: z.string().min(1).max(200),
  input: z.union([z.string(), z.array(z.union([z.string(), z.array(z.int())]))]).optional(),
});
const imagesSchema = z.looseObject({
  model: z.string().min(1).max(200),
  prompt: z.string().min(1).optional(),
});

app.post("/v1/embeddings", async (c) => {
  const input = await parseCodingRequest(c.req.raw, embeddingsSchema, reject(c));
  if (input instanceof Response) return input;
  return routePassthrough(c.env, "embeddings", input.model, input, c.req.raw.signal, c.var.requestId, {
    ...routingMeta(c), origin: new URL(c.req.url).origin,
  });
});

app.post("/v1/images/generations", async (c) => {
  const input = await parseCodingRequest(c.req.raw, imagesSchema, reject(c));
  if (input instanceof Response) return input;
  return routePassthrough(c.env, "images", input.model, input, c.req.raw.signal, c.var.requestId, {
    ...routingMeta(c), origin: new URL(c.req.url).origin,
  });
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

// Named export: tests call app.request directly; default serves fetch + cron.
export { app };
let started = false;
export default {
  fetch(request, env, ctx) {
    if (!started) {
      started = true;
      ctx.waitUntil(autoSyncPrices(env.DB));
    }
    return app.fetch(request, env, ctx);
  },
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(autoSyncPrices(env.DB));
    return scheduledCatalogRefresh(env, ctx);
  },
} satisfies ExportedHandler<Env>;
