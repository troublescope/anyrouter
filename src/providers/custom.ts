import { DEFAULT_ANTHROPIC_VERSION, type CustomProviderModel, type CustomProviderSettings, type CustomProviderType, type ModelMetadata } from "../admin/contracts";
import { decryptCredential, type EncryptedCredential } from "../credentials";
import { anthropic, inspectAnthropicStream } from "./anthropic";
import { openai } from "./openai";
import { responsesStream, responsesToCompletion, toResponsesBody } from "./responses";
import { invalidateRoutingHealth } from "../routing-health";
import { invalidateAccountModelCache } from "../catalog";
import { alternateEndpointHint, UpstreamError, type ProviderAdapter } from "./types";

export type StoredCustomProvider = CustomProviderSettings & { extra_headers?: EncryptedCredential };

export function readCustomProvider(raw: string | null): StoredCustomProvider | null {
  // D1 enforces valid JSON; the admin routes validate the settings before writing them.
  return raw === null ? null : JSON.parse(raw) as StoredCustomProvider;
}

export function publicCustomProvider(config: StoredCustomProvider) {
  const { base_url, auth_style, anthropic_version, request_timeout_ms, models_source, models, extra_headers } = config;
  return { prefix: config.prefix, base_url, auth_style, anthropic_version, request_timeout_ms, models_source, models, upstreamApiType: config.upstreamApiType, has_extra_headers: Boolean(extra_headers) };
}

export function customModelMetadata(model: CustomProviderModel): ModelMetadata {
  return {
    contextLength: model.context_length, supportsTools: model.supports_tools,
    supportsVision: model.supports_vision, supportsReasoning: model.supports_reasoning ?? (model.reasoning_efforts?.length ? true : undefined),
    reasoningEfforts: model.reasoning_efforts,
  };
}

export function findCustomModel(config: StoredCustomProvider | null, name: string) {
  return config?.models?.find(({ id, alias }) => id === name || alias === name);
}

class CustomProviderUrlError extends UpstreamError {
  constructor(message: string, status = 502) {
    super(status);
    this.message = message;
  }
}

export function validateCustomBaseUrl(raw: string, ownOrigin?: string): string {
  const invalid = () => new CustomProviderUrlError("Use a public HTTPS base URL without credentials, a query, or a fragment");
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(raw)?.[1];
  if (!authority || /[\\?#\s\x00-\x1f\x7f]/.test(raw) || authority.includes("@")) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.protocol !== "https:" || url.username || url.password) throw invalid();
  const host = url.hostname.replace(/\.+$/, "");
  const blocked = () => new CustomProviderUrlError("Private, local, and non-canonical IP addresses are not allowed");
  if ((!host.includes(".") && !host.startsWith("[")) || /(?:^|\.)(?:localhost|local|internal)$/.test(host)) throw blocked();
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    // WHATWG URLs normalize decimal, hex, octal, and shortened IPv4 spellings.
    const [a = 0, b = 0] = host.split(".").map(Number);
    if (authority.split(":", 1)[0] !== host || a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) throw blocked();
  } else if (host.startsWith("[") && (!/^\[[23][0-9a-f]{3}:/.test(host) || host.startsWith("[2002:"))) {
    // Only global-unicast IPv6 literals, excluding 6to4. This also rejects mapped IPv4.
    throw blocked();
  }
  if (ownOrigin) {
    const own = new URL(ownOrigin);
    if (own.protocol === url.protocol && own.hostname.replace(/\.+$/, "") === host && own.port === url.port) {
      throw new CustomProviderUrlError("The base URL cannot point to this Anyrouter Worker", 508);
    }
  }
  url.hostname = host;
  return url.href.replace(/\/+$/, "");
}

const reservedHeader = /^(?:authorization|proxy-.*|x-api-key|api-key|anthropic-version|x-anyrouter-hop|host|connection|content-length|transfer-encoding|te|trailer|upgrade|expect|cookie|keep-alive)$/i;

export function validCustomHeaders(headers: Record<string, string>): boolean {
  const names = Object.keys(headers);
  return names.length <= 32 && JSON.stringify(headers).length <= 8192 &&
    new Set(names.map((name) => name.toLowerCase())).size === names.length &&
    names.every((name) => !reservedHeader.test(name) && /^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) && /^[\x20-\x7e]*$/.test(headers[name]!));
}

export async function decryptCustomHeaders(env: Env, accountId: string, config: StoredCustomProvider | null) {
  if (!config?.extra_headers) return {};
  const headers = JSON.parse(await decryptCredential(env.ADMIN_CREDENTIALS_KEY, `${accountId}:headers`, config.extra_headers)) as Record<string, string>;
  if (!validCustomHeaders(headers)) throw new UpstreamError();
  return headers;
}

export function customProviderAdapter(
  type: CustomProviderType, config: CustomProviderSettings | null, extraHeaders: Record<string, string>, ownOrigin?: string, env?: Env,
): ProviderAdapter {
  if (!config) throw new UpstreamError();
  const { auth_style, anthropic_version, request_timeout_ms } = config;
  const baseUrl = validateCustomBaseUrl(config.base_url, ownOrigin);
  const isAnthropic = type === "anthropic-compatible";
  const base = isAnthropic ? anthropic : openai;
  let responses = !isAnthropic && config.upstreamApiType === "responses";
  let switchedAccount: string | undefined;
  const responsesUrl = `${baseUrl}${baseUrl.endsWith("/v1") ? "" : "/v1"}/responses`;
  const url = `${baseUrl}${isAnthropic ? "/v1/messages" : "/chat/completions"}`;
  const modelsUrl = `${baseUrl}${baseUrl.endsWith("/v1") ? "/models" : "/v1/models"}`;
  function headers(apiKey: string, initial?: HeadersInit): Headers {
    const result = new Headers(initial);
    result.delete("Authorization");
    result.delete("x-api-key");
    if (auth_style === "bearer") result.set("Authorization", `Bearer ${apiKey}`);
    else result.set("x-api-key", apiKey);
    if (isAnthropic) result.set("anthropic-version", anthropic_version ?? DEFAULT_ANTHROPIC_VERSION);
    for (const [name, value] of Object.entries(extraHeaders)) result.set(name, value);
    return result;
  }
  return {
    ...base,
    // A configured endpoint may itself be another router, so every custom call carries the hop.
    isRouter: true,
    requestTimeoutMs: request_timeout_ms,
    errorSecrets: Object.values(extraHeaders).map((value) => value.trim()),
    ...(isAnthropic ? { inspectNativeStream: inspectAnthropicStream } : {}),
    request(call, apiKey) {
      if (responses) return { url: responsesUrl, headers: headers(apiKey), body: toResponsesBody(call.input, call.upstreamModel) };
      const request = base.request(call, apiKey);
      return { url, headers: headers(apiKey, request.headers), body: request.body };
    },
    async recover({ accountId }, _key, status, body) {
      if (isAnthropic || ![400, 404].includes(status) || !alternateEndpointHint(responses, body)) return false;
      responses = !responses;
      switchedAccount = accountId;
      return true;
    },
    async persistEndpoint() {
      if (!env || !switchedAccount) return;
      // Preserve concurrent model/header edits and never switch a replacement endpoint.
      await env.DB.prepare(`UPDATE provider_accounts SET custom_config = json_set(custom_config, '$.upstreamApiType', ?)
        WHERE id = ? AND provider = 'openai-compatible' AND json_extract(custom_config, '$.base_url') = ?
        AND json_extract(custom_config, '$.upstreamApiType') IS ?`)
        .bind(responses ? 'responses' : 'chat_completions', switchedAccount, baseUrl, config.upstreamApiType ?? null).run();
      invalidateRoutingHealth(env);
      await invalidateAccountModelCache(env, type, switchedAccount);
      switchedAccount = undefined;
    },
    completion: (body, call) => responses ? responsesToCompletion(body, call) : base.completion(body, call),
    stream: call => responses ? responsesStream(call) : base.stream(call),
    models(apiKey) { return { url: modelsUrl, headers: headers(apiKey) }; },
  };
}
