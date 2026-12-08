import { Hono } from "hono";
import { protectAdmin } from "./admin/access";
import { admin } from "./admin/routes";
import { chatSchema } from "./api/chat-schema";
import { errorResponse } from "./api/errors";
import { BodyLimitError, readJson } from "./api/json";
import { FirecrawlError, firecrawlFetch, hasFirecrawlKey, webfetchSchema } from "./firecrawl";
import { renderWebFetchSkill } from "./skills/webfetch";
import type { FirecrawlEnv } from "./firecrawl";
import { mcp } from "./mcp";
import { apiKeyRateLimitPerMinute, checkFixedWindow } from "./rate-limit";
import { routeChat } from "./router";
import { findRouterKey, listModels } from "./storage";

export { AccountCooldown } from "./account-cooldown";

const MAX_CHAT_BYTES = 1024 * 1024;
const app = new Hono<{ Bindings: Env; Variables: { requestId: string; routerKeyId: string | null } }>();

app.use("*", async (c, next) => {
  const requestId = crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Request-Id", requestId);
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
});

app.use("/v1/*", async (c, next) => {
  const keyId = await findRouterKey(c.env.DB, c.req.header("Authorization"));
  if (!keyId) {
    return errorResponse(401, "invalid_api_key", "Missing or invalid router API key", {
      headers: { "WWW-Authenticate": 'Bearer realm="anyrouter"' },
    });
  }
  c.set("routerKeyId", keyId);
  const verdict = await checkFixedWindow(
    c.env.SEARCH_CACHE,
    `apikey:${keyId}`,
    apiKeyRateLimitPerMinute(c.env),
  );
  if (!verdict.allowed) {
    return errorResponse(429, "rate_limit_exceeded", "Router API key rate limit exceeded", {
      headers: { "Retry-After": String(verdict.retryAfterSeconds) },
    });
  }
  await next();
});

app.get("/v1/models", async (c) => c.json({ object: "list", data: await listModels(c.env) }));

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
    const path = issue?.path.map(String).join(".");
    const unknownKey = issue?.code === "unrecognized_keys" ? issue.keys[0] : undefined;
    return errorResponse(400, "invalid_request", unknownKey ? "Unsupported chat parameter" : issue?.message ?? "Invalid request", {
      param: [path, unknownKey?.slice(0, 80)].filter(Boolean).join(".") || null,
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
  return routeChat(c.env, result.data, c.req.raw.signal, c.var.requestId, {
    routerKeyId: c.var.routerKeyId ?? null,
    waitUntil: (promise) => {
      try { c.executionCtx.waitUntil(promise); } catch {}
    },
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

app.notFound(() => errorResponse(404, "not_found", "Route not found"));
app.onError((_error, c) => {
  console.error(JSON.stringify({ message: "unhandled_request_error", request_id: c.var.requestId }));
  return errorResponse(500, "internal_error", "Unexpected router error");
});

export default app;
