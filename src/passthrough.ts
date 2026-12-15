// Non-chat passthrough endpoints (embeddings, image generations), ported
// from Floway's data-plane passthrough shape: resolve the model through the
// same combo/prefixed resolution, relay the JSON body with the upstream
// model substituted, preserve upstream status/body, fail over only on
// 429/5xx, and go through the account's proxy transport when configured.
// Only OpenAI-compatible bases participate in v1 (built-ins with a known
// API root, plus openai-compatible custom accounts); Anthropic-shaped and
// dedicated adapters have no embeddings/images surface to relay to.

import { isCustomProviderType } from "./admin/contracts";
import { errorResponse } from "./api/errors";
import { findPrefixedTargets } from "./catalog";
import { decryptCredential } from "./credentials";
import { createFailoverProxyTransport } from "./net/proxy";
import { proxyLabel, readProxyConfig } from "./net/proxy-config";
import { resolveTargetProxy } from "./net/target-proxy";
import { cloudflareSocketDial } from "./net/socket-dial";
import { decryptCustomHeaders, readCustomProvider, validateCustomBaseUrl } from "./providers/custom";
import { OPENAI_COMPATIBLE_BASES } from "./providers/openai";
import { redactUpstreamError } from "./redact";
import { findTargets, readProviderKeys, type RouteTarget } from "./storage";
import { enqueueUsageLog, logTokens } from "./usage";
import { tokenCounts, type TokenCounts } from './cost';
import type { UpstreamUsage } from './providers/types';
import type { TrafficAttempt } from "./admin/contracts";

export type PassthroughKind = "embeddings" | "images";
const PASSTHROUGH_TIMEOUT_MS = 10 * 60_000;

export interface PassthroughMeta {
  routerKeyId?: string | null;
  tokenName?: string;
  allowedModels?: string[] | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Worker origin, for the custom base-URL self-reference guard. */
  origin?: string;
}

function passthroughBase(target: RouteTarget, origin?: string): string | null {
  if (isCustomProviderType(target.provider)) {
    if (target.provider !== "openai-compatible") return null;
    const config = readCustomProvider(target.custom_config);
    if (!config) return null;
    try {
      return validateCustomBaseUrl(config.base_url, origin);
    } catch {
      return null;
    }
  }
  return OPENAI_COMPATIBLE_BASES[target.provider] ?? null;
}

async function passthroughHeaders(env: Env, target: RouteTarget, apiKey: string): Promise<Headers> {
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
  if (isCustomProviderType(target.provider)) {
    const config = readCustomProvider(target.custom_config);
    if (config?.auth_style === "x-api-key") headers.set("x-api-key", apiKey);
    else headers.set("Authorization", `Bearer ${apiKey}`);
    for (const [name, value] of Object.entries(await decryptCustomHeaders(env, target.account_id, config))) {
      headers.set(name, value);
    }
    return headers;
  }
  headers.set("Authorization", `Bearer ${apiKey}`);
  return headers;
}

export async function routePassthrough(
  env: Env,
  kind: PassthroughKind,
  model: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  requestId: string,
  meta: PassthroughMeta = {},
): Promise<Response> {
  const startedAt = Date.now();
  const attempts: TrafficAttempt[] = [];
  const record = (fields: {
    accountId: string | null; provider: string | null; upstreamModel: string | null;
    httpStatus: number; errorCode: string | null; tokens?: TokenCounts;
  }) => {
    enqueueUsageLog(env.DB, {
      attempts,
      requestId,
      routerKeyId: meta.routerKeyId ?? null,
      tokenName: meta.tokenName,
      accountId: fields.accountId,
      requestedModel: model,
      provider: fields.provider,
      upstreamModel: fields.upstreamModel,
      httpStatus: fields.httpStatus,
      errorCode: fields.errorCode,
      streamed: false,
      latencyMs: Date.now() - startedAt,
      ...logTokens(fields.tokens),
      savedTokens: 0,
      savedChars: 0,
      compressionFailures: 0,
    }, meta.waitUntil);
  };

  if (meta.allowedModels && !meta.allowedModels.includes(model)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "Unknown model alias", { param: "model" });
  }
  const targets = (await findTargets(env.DB, model))?.targets ?? await findPrefixedTargets(env.DB, model);
  if (!targets) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "Unknown model alias", { param: "model" });
  }
  if (!targets.length) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider is enabled for this model");
  }

  let keys: ReadonlyMap<string, string> = new Map();
  try {
    keys = readProviderKeys(env.PROVIDER_API_KEYS);
  } catch {
    console.error(JSON.stringify({ message: "invalid_provider_keys_configuration", request_id: requestId }));
  }
  let proxies: ReturnType<typeof readProxyConfig> | null = null;
  try {
    proxies = readProxyConfig(env);
  } catch {
    console.error(JSON.stringify({ message: "invalid_proxy_configuration", request_id: requestId }));
  }

  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(PASSTHROUGH_TIMEOUT_MS)]);
  const path = kind === "embeddings" ? "embeddings" : "images/generations";
  let attempted = false;
  let lastStatus = 502;

  for (const target of targets) {
    if (signal.aborted) {
      record({ accountId: target.account_id, provider: target.provider, upstreamModel: target.upstream_model, httpStatus: 499, errorCode: "client_disconnected" });
      return errorResponse(499, "client_disconnected", "Client closed the request");
    }
    const base = passthroughBase(target, meta.origin);
    if (!base) continue;
    let apiKey: string | undefined;
    try {
      apiKey = target.credential
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, target.account_id, target.credential)
        : keys.get(target.secret_ref);
    } catch {
      console.error(JSON.stringify({ message: "provider_credential_unavailable", request_id: requestId, account_id: target.account_id }));
      continue;
    }
    if (!apiKey) continue;
    attempted = true;
    const headers = await passthroughHeaders(env, target, apiKey).catch(() => null);
    if (!headers) continue;
    const proxy = await resolveTargetProxy(env, target, proxies);
    const transport = proxy
      ? createFailoverProxyTransport(proxy, cloudflareSocketDial, (stage) => {
        console.warn(JSON.stringify({
          message: "proxy_dial_failed_fallback_direct", request_id: requestId, proxy: proxyLabel(proxy), stage,
        }));
      })
      : undefined;
    const init = {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, model: target.upstream_model }),
      signal: combinedSignal,
    };
    let response: Response;
    const sentAt = Date.now();
    try {
      response = transport ? await transport(`${base}/${path}`, init) : await fetch(`${base}/${path}`, { ...init, redirect: "error" });
    } catch (error) {
      lastStatus = 502;
      attempts.push({ accountId: target.account_id, latencyMs: Date.now() - sentAt, status: 502 });
      console.warn(JSON.stringify({
        message: "passthrough_attempt_failed", request_id: requestId, account_id: target.account_id,
        detail: redactUpstreamError(error instanceof Error ? error.message : String(error), [apiKey]),
      }));
      continue;
    }
    const text = await response.text().catch(() => "");
    attempts.push({ accountId: target.account_id, latencyMs: Date.now() - sentAt, status: response.status });
    const relay = new Response(text, {
      status: response.status,
      headers: { "Content-Type": response.headers.get("content-type") ?? "application/json" },
    });
    if (response.ok) {
      let usage: UpstreamUsage | undefined;
      try {
        usage = JSON.parse(text)?.usage;
      } catch { /* non-JSON success body: usage stays unknown */ }
      const input = body.input ?? body.prompt ?? '';
      const chars = typeof input === 'string' ? input.length : JSON.stringify(input).length;
      const tokens = tokenCounts(kind === 'embeddings' ? { completion_tokens: 0, ...usage } : usage, Math.ceil(chars / 4), 0);
      record({
        accountId: target.account_id, provider: target.provider, upstreamModel: target.upstream_model,
        httpStatus: response.status, errorCode: null, tokens,
      });
      return relay;
    }
    console.warn(JSON.stringify({
      message: "passthrough_upstream_failed", request_id: requestId, account_id: target.account_id,
      status: response.status, body: redactUpstreamError(text.slice(0, 512), [apiKey]),
    }));
    lastStatus = response.status;
    if (response.status === 429 || response.status >= 500) continue;
    record({
      accountId: target.account_id, provider: target.provider, upstreamModel: target.upstream_model,
      httpStatus: response.status, errorCode: "provider_rejected_request",
    });
    return relay;
  }

  if (!attempted) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider with a passthrough surface is enabled for this model");
  }
  record({ accountId: null, provider: null, upstreamModel: null, httpStatus: lastStatus === 429 ? 429 : 502,
    errorCode: lastStatus === 429 ? 'rate_limit_exceeded' : 'upstream_unavailable' });
  return errorResponse(lastStatus === 429 ? 429 : 502, lastStatus === 429 ? "rate_limit_exceeded" : "upstream_unavailable",
    lastStatus === 429 ? "All available providers are rate limited" : "No provider completed the request");
}
