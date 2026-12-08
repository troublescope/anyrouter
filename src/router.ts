import type { ChatRequest } from "./api/chat-schema";
import { errorResponse } from "./api/errors";
import { findAutoTargets, findPrefixedTargets } from "./catalog";
import { decryptCredential, sha256Hex } from "./credentials";
import { FIRECRAWL_TOOLS, runFirecrawlTool } from "./firecrawl";
import type { FirecrawlEnv } from "./firecrawl";
import { adapters } from "./providers";
import { executeProvider } from "./providers/execute";
import { UpstreamError } from "./providers/types";
import { findTargets, readProviderKeys } from "./storage";
import type { RouteTarget } from "./storage";
import { extractUsageMetrics, updateUsageMetrics, writeUsageLog } from "./usage";
import type { UpstreamUsage } from "./usage";

function cooldownMs({ status, retryAfter }: UpstreamError): number {
  const fallback = status === 429 || status === 401 || status === 403 ? 60_000 :
    status === 408 || status >= 500 ? 15_000 : 0;
  if (!fallback || !retryAfter) return fallback;
  const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  return Number.isNaN(delay) ? fallback : Math.min(24 * 60 * 60_000, Math.max(1000, delay));
}

function clientDisconnected() {
  return errorResponse(499, "client_disconnected", "Client closed the request");
}

function promptCacheKey(input: ChatRequest): string {
  const system = input.messages.filter((m) => m.role === "system" || m.role === "developer");
  const firstTurn = input.messages.find((m) => m.role !== "system" && m.role !== "developer") ?? null;
  return JSON.stringify({ model: input.model, tools: input.tools ?? null, system, firstTurn });
}

/**
 * Orders combo targets via Rendezvous (HRW) hashing on the stable prompt prefix
 * so multi-turn conversations stay sticky to one upstream target for prompt caching,
 * while different conversations balance across all healthy targets.
 */
async function orderTargetsByCacheAffinity(targets: RouteTarget[], input: ChatRequest): Promise<RouteTarget[]> {
  if (targets.length <= 1) return targets;
  const prefixHash = await sha256Hex(promptCacheKey(input));
  const scored = await Promise.all(targets.map(async (target, index) => ({
    target,
    index,
    score: await sha256Hex(`${prefixHash}:${target.account_id}:${target.upstream_model}`),
  })));
  scored.sort((a, b) => (a.score === b.score ? a.index - b.index : a.score < b.score ? 1 : -1));
  return scored.map((entry) => entry.target);
}

type AssistantToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type CompletionPayload = {
  choices?: Array<{
    message?: { role?: "assistant"; content?: string | null; tool_calls?: AssistantToolCall[] };
  }>;
};

async function runSearchLoop(
  env: FirecrawlEnv,
  provider: RouteTarget["provider"],
  accountId: string,
  upstreamModel: string,
  input: ChatRequest,
  created: number,
  apiKey: string,
  signal: AbortSignal,
  onStreamError: (error: UpstreamError) => Promise<void>,
): Promise<Response> {
  const existingNames = new Set(input.tools?.map((tool) => tool.function.name));
  const extraTools = FIRECRAWL_TOOLS.filter((tool) => !existingNames.has(tool.function.name));
  const firecrawlNames = new Set(extraTools.map((tool) => tool.function.name));
  let current: ChatRequest = {
    ...input,
    tools: [...(input.tools ?? []), ...extraTools],
  };

  for (let round = 0; round < 3; round++) {
    const response = await executeProvider(adapters[provider]!, { input: current, upstreamModel, created, accountId }, apiKey, signal, onStreamError);
    const data = await response.json<CompletionPayload>();
    const assistant = data.choices?.[0]?.message;
    const calls = assistant?.tool_calls?.filter((call) => firecrawlNames.has(call.function.name)) ?? [];
    if (!calls.length) return Response.json(data);

    const toolMessages = await Promise.all(calls.map(async (call) => ({
      role: "tool" as const,
      tool_call_id: call.id,
      content: await runFirecrawlTool(env, call.function.name, call.function.arguments, signal),
    })));
    current = {
      ...current,
      messages: [
        ...current.messages,
        { role: "assistant" as const, content: assistant?.content ?? null, tool_calls: assistant?.tool_calls },
        ...toolMessages,
      ],
    };
  }

  return executeProvider(adapters[provider]!, { input: current, upstreamModel, created, accountId }, apiKey, signal, onStreamError);
}

export interface RouteChatMeta {
  routerKeyId?: string | null;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export async function routeChat(
  env: Env,
  input: ChatRequest,
  signal: AbortSignal,
  requestId: string,
  meta: RouteChatMeta = {},
): Promise<Response> {
  const startedAt = Date.now();
  const record = (fields: {
    accountId: string | null;
    provider: string | null;
    upstreamModel: string | null;
    httpStatus: number;
    errorCode: string | null;
    promptTokens?: number | null;
    completionTokens?: number | null;
    cachedTokens?: number | null;
    costUsdMicros?: number | null;
  }) => {
    const task = writeUsageLog(env.DB, {
      requestId,
      routerKeyId: meta.routerKeyId ?? null,
      accountId: fields.accountId,
      requestedModel: input.model,
      provider: fields.provider,
      upstreamModel: fields.upstreamModel,
      httpStatus: fields.httpStatus,
      errorCode: fields.errorCode,
      streamed: Boolean(input.stream),
      latencyMs: Date.now() - startedAt,
      promptTokens: fields.promptTokens ?? null,
      completionTokens: fields.completionTokens ?? null,
      cachedTokens: fields.cachedTokens ?? null,
      costUsdMicros: fields.costUsdMicros ?? null,
    });
    if (meta.waitUntil) meta.waitUntil(task);
    else void task;
  };

  const targets = await findTargets(env.DB, input.model)
    ?? await findPrefixedTargets(env.DB, input.model)
    ?? await findAutoTargets(env, input.model);
  if (!targets) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "Unknown model alias", { param: "model" });
  }
  if (!targets.length) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider is enabled for this model");
  }
  const orderedTargets = await orderTargetsByCacheAffinity(targets, input);

  let keys: ReadonlyMap<string, string> = new Map();
  try {
    keys = readProviderKeys(env.PROVIDER_API_KEYS);
  } catch {
    console.error(JSON.stringify({ message: "invalid_provider_keys_configuration", request_id: requestId }));
  }
  const failures: number[] = [];
  let attempted = false;
  let earliest = Infinity;
  const created = Math.floor(Date.now() / 1000);

  for (const target of orderedTargets) {
    if (signal.aborted) return clientDisconnected();
    const logFields = { request_id: requestId, account_id: target.account_id, provider: target.provider };
    let apiKey: string | undefined;
    try {
      apiKey = target.credential
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, target.account_id, target.credential)
        : keys.get(target.secret_ref);
    } catch {
      console.error(JSON.stringify({ message: "provider_credential_unavailable", ...logFields }));
      continue;
    }
    if (!apiKey) {
      console.warn(JSON.stringify({ message: "provider_key_missing", ...logFields }));
      continue;
    }
    const stub = env.ACCOUNT_COOLDOWN.getByName(target.account_id);
    try {
      const active = await stub.getCooldown();
      if (active) {
        earliest = Math.min(earliest, active.until_ms);
        failures.push(active.status);
        continue;
      }
    } catch {
      console.error(JSON.stringify({ message: "cooldown_read_failed", ...logFields }));
      continue;
    }
    if (signal.aborted) return clientDisconnected();

    async function recordFailure(failure: UpstreamError, phase: "initial" | "stream") {
      console.warn(JSON.stringify({ message: "provider_attempt_failed", ...logFields, status: failure.status, phase }));
      // Don't lock out client retries on transient 5xx when there is only one target to try.
      if (orderedTargets.length === 1 && failure.status !== 429 && failure.status !== 401 && failure.status !== 403) return;
      const delay = cooldownMs(failure);
      if (!delay) return;
      const retryAt = Date.now() + delay;
      try {
        await stub.extendCooldown(retryAt, failure.status);
        return retryAt;
      } catch {
        console.error(JSON.stringify({ message: "cooldown_write_failed", ...logFields }));
      }
    }

    attempted = true;
    try {
      const onStreamUsage = (usage: UpstreamUsage) => {
        const task = updateUsageMetrics(
          env.DB,
          requestId,
          extractUsageMetrics(usage, target.upstream_model),
          Date.now() - startedAt,
        );
        if (meta.waitUntil) meta.waitUntil(task);
        else void task;
      };
      const response = input.search === "auto" && !input.stream
        ? await runSearchLoop(env as FirecrawlEnv, target.provider, target.account_id, target.upstream_model, input, created, apiKey, signal,
          async (error) => { await recordFailure(error, "stream"); })
        : await executeProvider(adapters[target.provider]!, { input, upstreamModel: target.upstream_model, created, accountId: target.account_id },
          apiKey, signal, async (error) => { await recordFailure(error, "stream"); }, onStreamUsage);
      const metrics = !input.stream
        ? extractUsageMetrics(
          (await response.clone().json<{ usage?: UpstreamUsage }>().catch(() => null))?.usage,
          target.upstream_model,
        )
        : { promptTokens: null, completionTokens: null, cachedTokens: null, costUsdMicros: null };
      record({
        accountId: target.account_id,
        provider: target.provider,
        upstreamModel: target.upstream_model,
        httpStatus: response.status,
        errorCode: null,
        ...metrics,
      });
      return response;
    } catch (error) {
      if (signal.aborted) return clientDisconnected();
      const failure = error instanceof UpstreamError ? error : new UpstreamError();
      failures.push(failure.status);
      const retryAt = await recordFailure(failure, "initial");
      if (retryAt) earliest = Math.min(earliest, retryAt);
    }
  }

  const headers = Number.isFinite(earliest)
    ? { "Retry-After": String(Math.max(1, Math.ceil((earliest - Date.now()) / 1000))) }
    : undefined;
  if (failures.length && failures.every((status) => status === 429)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 429, errorCode: "rate_limit_exceeded" });
    return errorResponse(429, "rate_limit_exceeded", "All available providers are rate limited", { headers });
  }
  if (!attempted) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider is currently available", { headers });
  }
  if (failures.every((status) => status === 400 || status === 413 || status === 422)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 400, errorCode: "provider_rejected_request" });
    return errorResponse(400, "provider_rejected_request", "No provider accepted these chat parameters");
  }
  if (failures.every((status) => status === 504)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 504, errorCode: "upstream_timeout" });
    return errorResponse(504, "upstream_timeout", "Upstream requests timed out", { headers });
  }
  record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 502, errorCode: "upstream_unavailable" });
  return errorResponse(502, "upstream_unavailable", "No provider completed the request", { headers });
}
