import { overrideWindow, type RoutingKey, type TargetHealth } from "./account-cooldown";
import { isCustomProviderType, type ComboStrategy } from "./admin/contracts";
import type { ChatOutput } from "./api/chat-output";
import type { ChatRequest } from "./api/chat-schema";
import { errorResponse as defaultErrorResponse } from "./api/errors";
import type { RouterHop } from "./api/hop";
import type { NativeMessagesRequest } from "./api/messages-input";
import { attachCachedMetadata, findAutoTargets, findPrefixedTargets } from "./catalog";
import { promptCacheKey } from "./affinity";
import { decryptCredential, sha256Hex } from "./credentials";
import { FIRECRAWL_TOOLS, runFirecrawlTool } from "./firecrawl";
import type { FirecrawlEnv } from "./firecrawl";
import { createFailoverProxyTransport } from "./net/proxy";
import { proxyLabel, readProxyConfig, type ProxyConfig } from "./net/proxy-config";
import { resolveTargetProxy } from "./net/target-proxy";
import { cloudflareSocketDial } from "./net/socket-dial";
import { accountAdapter } from './providers/compatibility';
import { acceptsEffort } from './reasoning';
import { executeProvider } from "./providers/execute";
import { INCOMPLETE_FRAME, sseResponse, STREAM_INCOMPLETE, STREAM_INCOMPLETE_MESSAGE, StreamIncompleteError } from "./providers/sse";
import { UpstreamError, type ProviderCall, type UpstreamUsage } from "./providers/types";
import { routingHealth, routingKeyId } from "./routing-health";
import { findTargets, readProviderKeys, type RouteTarget } from "./storage";
import { applyTokenSaver, readTokenSaverSettings } from "./token-saver";
import { enqueueUsageLog, logTokens } from "./usage";
import { tokenCounts, type TokenCounts } from './cost';
import type { StreamMetrics, TrafficAttempt } from "./admin/contracts";

function retryAfterUntil(value: string | null): number {
  const now = Date.now();
  const header = value?.trim();
  if (!header) return 0;
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isSafeInteger(until) && until > now ? until : 0;
}

function classifyFailure({ status, code }: UpstreamError) {
  if (status === 508) return "loop";
  if (status === 429 || status >= 500 || code === 'model_unavailable') return "transient";
  if (status === 401 || status === 403) return "reauth";
  if (status === 404 && code === "model_not_found") return "missing";
  if (status === 400 && code === "content_blocked") return "content";
  if (status === 400 && code === "context_length_exceeded") return "context";
  if (status === 400 || status === 413 || status === 422) return "client";
  return "other";
}

const LATENCY_EXPLORATION_AFTER_MS = 60_000;
const CONTEXT_SAFETY_MARGIN = 256;

const targetKey = (target: RouteTarget): RoutingKey => [target.account_id, target.upstream_model];

function missingSearchTools(input: ChatRequest) {
  return FIRECRAWL_TOOLS.filter(tool => !input.tools?.some(existing => existing.function.name === tool.function.name));
}

function promptRequirements(input: ChatRequest) {
  const requiresTools = Boolean(input.tools?.length) || input.search === "auto";
  let requiresVision = false;
  let chars = input.tools ? JSON.stringify(input.tools).length : 0;
  for (const message of input.messages) {
    if (typeof message.content === "string") chars += message.content.length;
    else for (const part of message.content ?? []) {
      if (part.type === "text") chars += part.text.length;
      else requiresVision = true;
    }
    if (message.role === "assistant") {
      chars += message.refusal?.length ?? 0;
      for (const call of message.tool_calls ?? []) chars += call.function.arguments.length;
    }
  }
  return { requiresTools, requiresVision, promptTokens: Math.ceil(chars / 4) };
}

function fitsContext(target: RouteTarget, input: ChatRequest, promptTokens: number): boolean {
  const contextLength = target.metadata?.contextLength;
  if (contextLength === undefined) return true;
  const hasOutputLimit = input.max_completion_tokens !== undefined || input.max_tokens !== undefined ||
    target.provider === "anthropic" || target.provider === "anthropic-compatible";
  return promptTokens + (hasOutputLimit ? CONTEXT_SAFETY_MARGIN + 1 : 0) <= contextLength;
}

function limitCall(call: ProviderCall, target: RouteTarget, promptTokens: number): ProviderCall {
  const contextLength = target.metadata?.contextLength;
  if (contextLength === undefined) return call;
  const maxOutputTokens = contextLength - promptTokens - CONTEXT_SAFETY_MARGIN;
  const { input } = call;
  const field = input.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
  const requested = input[field];
  return { ...call, maxOutputTokens, input: requested !== undefined && requested > maxOutputTokens
    ? { ...input, [field]: maxOutputTokens } : input };
}

async function rankTargets(
  targets: RouteTarget[], input: ChatRequest, strategy: ComboStrategy,
  health: Map<string, TargetHealth | undefined>, turn: number,
): Promise<RouteTarget[]> {
  if (targets.length < 2) return targets;
  switch (strategy) {
    case "round_robin": {
      const offset = turn % targets.length;
      return [...targets.slice(offset), ...targets.slice(0, offset)];
    }
    case "weighted":
      // Sorting independent exponential draws samples by weight without replacing failed targets.
      return targets.map((target) => ({ target, draw: -Math.log(1 - Math.random()) / target.weight }))
        .sort((a, b) => a.draw - b.draw).map(({ target }) => target);
    case "fastest": {
      const now = Date.now();
      const latency = (target: RouteTarget) => {
        const state = health.get(routingKeyId(targetKey(target)));
        // Give unmeasured and stale targets a turn without making separate probe requests.
        return state && now - state.sampled_at < LATENCY_EXPLORATION_AFTER_MS ? state.ttfb_ms ?? 0 : 0;
      };
      return targets.sort((a, b) => latency(a) - latency(b));
    }
    case "cheapest": {
      const price = ({ upstream_model, metadata }: RouteTarget) => upstream_model.toLowerCase().endsWith(":free") ? 0
        : (metadata?.promptPricePerM ?? Infinity) + (metadata?.completionPricePerM ?? Infinity);
      return targets.sort((a, b) => price(a) - price(b));
    }
    case "priority": {
      const priorities = targets.map((target) => target.priority);
      if (new Set(priorities).size === targets.length) return targets.sort((a, b) => a.priority - b.priority);
      const prefixHash = await sha256Hex(promptCacheKey(input));
      const scored = await Promise.all(targets.map(async (target) => ({
        target,
        score: priorities.indexOf(target.priority) === priorities.lastIndexOf(target.priority) ? ""
          : await sha256Hex(`${prefixHash}:${routingKeyId(targetKey(target))}`),
      })));
      return scored.sort((a, b) => a.target.priority - b.target.priority || b.score.localeCompare(a.score)).map(({ target }) => target);
    }
  }
}

type AssistantToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type CompletionPayload = {
  choices?: Array<{
    message?: { role?: "assistant"; content?: string | null; tool_calls?: AssistantToolCall[] };
  }>;
};

async function runSearchLoop(
  env: FirecrawlEnv,
  input: ChatRequest,
  firecrawlNames: ReadonlySet<string>,
  signal: AbortSignal,
  send: (input: ChatRequest) => Promise<Response>,
): Promise<Response> {
  let current = input;
  for (let round = 0; round < 3; round++) {
    const response = await send(current);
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

  return send(current);
}

export interface RouteChatMeta {
  routerKeyId?: string | null;
  tokenName?: string;
  /** null/undefined = unrestricted; array = only these client-visible models. */
  allowedModels?: string[] | null;
  routerHop?: RouterHop;
  output?: ChatOutput;
  nativeMessages?: NativeMessagesRequest;
  waitUntil?: (promise: Promise<unknown>) => void;
  noCompress?: boolean;
}

export async function routeChat(
  env: Env,
  input: ChatRequest,
  signal: AbortSignal,
  requestId: string,
  meta: RouteChatMeta = {},
): Promise<Response> {
  const startedAt = Date.now();
  let savedTokens = 0;
  let savedChars = 0;
  let compressionFailures = 0;
  if (!meta.noCompress && input.messages.some((message) => message.role === "tool")) {
    try {
      const settings = await readTokenSaverSettings(env.DB);
      ({ savedTokens, savedChars, failures: compressionFailures } = applyTokenSaver(input, settings));
    } catch {
      // A settings read failure must not block routing or enable a disabled feature.
      console.warn(JSON.stringify({ message: "token_saver_settings_unavailable", request_id: requestId }));
    }
    if (compressionFailures) {
      console.warn(JSON.stringify({ message: "token_saver_failures", request_id: requestId, failures: compressionFailures }));
    }
  }
  const withSavedHeader = (response: Response) => {
    response.headers.set("x-anyrouter-saved-tokens", String(savedTokens));
    return response;
  };
  const respondError = meta.output?.error ?? defaultErrorResponse;
  const errorResponse: typeof defaultErrorResponse = (...args) => withSavedHeader(respondError(...args));
  const clientDisconnected = () => errorResponse(499, "client_disconnected", "Client closed the request");
  let endpointDetail: string | undefined;
  let endpointAccount: string | undefined;
  const attempts: TrafficAttempt[] = [];
  let reason: string | undefined;
  let intendedTarget = input.model;
  const { routerKeyId, waitUntil } = meta;
  const { model: requestedModel, stream: streamed } = input;
  const record = (fields: {
    accountId: string | null;
    provider: string | null;
    upstreamModel: string | null;
    httpStatus: number;
    errorCode: string | null;
    tokens?: TokenCounts;
  }) => {
    enqueueUsageLog(env.DB, {
      attempts,
      requestId,
      routerKeyId: routerKeyId ?? null,
      tokenName: meta.tokenName,
      accountId: fields.accountId,
      requestedModel,
      provider: fields.provider,
      upstreamModel: fields.upstreamModel,
      httpStatus: fields.httpStatus,
      errorCode: fields.errorCode,
      reason: reason ?? (fields.httpStatus >= 400 && [401,403].includes(attempts.at(-1)?.status ?? 0)
        ? 'Provider credentials rejected. Verify credentials in Providers, then choose Retry now.' : undefined), intendedTarget,
      endpointDetail: fields.accountId === endpointAccount ? endpointDetail : undefined,
      streamed: Boolean(streamed),
      latencyMs: Date.now() - startedAt,
      ...logTokens(fields.tokens),
      savedTokens,
      savedChars,
      compressionFailures,
    }, waitUntil);
  };

  if (meta.allowedModels && !meta.allowedModels.includes(input.model)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "Unknown model alias", { param: "model" });
  }
  const combo = await findTargets(env.DB, input.model);
  const strategy = combo?.strategy ?? "priority";
  const targets = combo?.targets ?? await findPrefixedTargets(env.DB, input.model)
    ?? await findAutoTargets(env, input.model, meta.routerHop, input.reasoning_effort);
  if (!targets) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "Unknown model alias", { param: "model" });
  }
  if (!targets.length) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider is enabled for this model");
  }
  await attachCachedMetadata(env, targets);
  const searchTools = input.search === "auto" ? missingSearchTools(input) : [];
  const providerInput = searchTools.length ? { ...input, tools: [...(input.tools ?? []), ...searchTools] } : input;
  const { requiresTools, requiresVision, promptTokens } = promptRequirements(providerInput);
  // Avoid capturing providerInput in the lexical scope shared with stream callbacks.
  const capable: RouteTarget[] = [];
  for (const target of targets) {
    if (requiresTools && target.metadata?.supportsTools === false) continue;
    const native = meta.nativeMessages && (target.provider === 'anthropic' || target.provider === 'anthropic-compatible');
    if (!native && !acceptsEffort(target.metadata, input.reasoning_effort)) continue;
    if (target.provider === 'antigravity' && input.reasoning_effort && input.reasoning_effort !== 'none') continue;
    if (requiresVision && target.metadata?.supportsVision === false) continue;
    if (fitsContext(target, providerInput, promptTokens)) capable.push(target);
  }
  if (targets.length === 1) intendedTarget = `${targets[0]!.provider}/${targets[0]!.upstream_model}`;
  if (!capable.length) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 400, errorCode: "no_capable_target" });
    return errorResponse(400, "no_capable_target", "No target supports the requested input and context length");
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
  // A dial that fails before any request bytes are sent (proxy unreachable,
  // handshake/TLS failure) falls back to direct fetch so a broken proxy
  // entry degrades to the pre-proxy behavior instead of failing requests;
  // failures after that point surface as upstream errors and fail over.
  const transportFor = (proxy: ProxyConfig | null) => proxy
    ? createFailoverProxyTransport(proxy, cloudflareSocketDial, (stage) => {
      console.warn(JSON.stringify({
        message: "proxy_dial_failed_fallback_direct", request_id: requestId, proxy: proxyLabel(proxy), stage,
      }));
    })
    : undefined;
  if (signal.aborted) return clientDisconnected();
  const configured = capable.filter((target) => target.credential || (!isCustomProviderType(target.provider) && keys.has(target.secret_ref)));
  const health = routingHealth(env, meta.waitUntil);
  const snapshot = await health.snapshot(configured.map(targetKey), strategy === "round_robin" && configured.length > 1 ? input.model : undefined);
  const now = Date.now();
  const failures: number[] = [];
  let earliest = Infinity;
  let missingModel = false;
  function blocked(status: number | null, until: number) {
    if (status !== null) failures.push(status);
    if (until > Date.now()) earliest = Math.min(earliest, until);
  }
  const ready: RouteTarget[] = [];
  const softOpen: { target: RouteTarget; until: number }[] = [];
  for (const target of configured) {
    const auth = snapshot.accounts.get(target.account_id);
    const state = snapshot.targets.get(routingKeyId(targetKey(target)));
    if (auth && auth.open_until > now) {
      blocked(auth.status, auth.open_until);
    } else if (state?.state === "open" && state.open_until > now) {
      blocked(state.status, state.open_until);
      missingModel ||= state.status === 404;
      if (state.hard_until <= now && state.open_until-now <= overrideWindow(env.COOLDOWN_OVERRIDE_MS)) softOpen.push({ target, until: state.open_until });
    } else if (state?.state === "half_open" && state.probe_until > now) {
      blocked(state.status, now + 1000);
    } else {
      ready.push(target);
    }
  }
  // Exhaust ordinary fallbacks first. A denied lease must not strand other probes.
  const orderedTargets = await rankTargets(ready, input, strategy, snapshot.targets, snapshot.turn);
  const overrides = new Set(softOpen.sort((a,b) => a.until - b.until).map(entry => entry.target));
  orderedTargets.push(...overrides);
  const failedAccounts = new Set<string>();
  let incomplete: { target: RouteTarget; usage: UpstreamUsage | undefined } | undefined;
  let attempted = false;
  let streamedTargets = 0;
  let lastChance = false;
  const created = Math.floor(Date.now() / 1000);

  for (let i = 0; i < orderedTargets.length; i++) {
    if (streamedTargets >= 2) break;
    const target = orderedTargets[i]!;
    const onEndpointMismatch = (detail: string) => {
      endpointAccount = target.account_id;
      endpointDetail = detail;
    };
    if (signal.aborted) return clientDisconnected();
    if (failedAccounts.has(target.account_id)) continue;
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
    if (!apiKey || signal.aborted) {
      if (signal.aborted) return clientDisconnected();
      continue;
    }
    const key = targetKey(target);
    const state = snapshot.targets.get(routingKeyId(key));
    let probeId: string | null = null;
    let cooldownOverride = false;
    if (state && state.state !== "closed") {
      const claim = await health.claim(key, requestId, overrides.has(target));
      if (!claim?.admitted) {
        blocked(claim?.account?.status ?? claim?.target?.status ?? state.status, now + 1000);
        continue;
      }
      if (claim.probe) probeId = requestId;
      cooldownOverride = !!claim.override;
    }
    const startedAt = Date.now();
    const neutral = () => {
      if (probeId) health.report(key, { startedAt, probeId, outcome: { kind: "neutral" } });
    };
    if (signal.aborted) {
      neutral();
      return clientDisconnected();
    }
    function recordFailure(failure: UpstreamError, phase: "initial" | "stream") {
      console.warn(JSON.stringify({ message: "provider_attempt_failed", ...logFields, status: failure.status, phase }));
      const kind = classifyFailure(failure);
      if (kind === "transient" || kind === "reauth" || kind === "missing" || kind === "content") {
        if (kind === "reauth") failedAccounts.add(target.account_id);
        missingModel ||= kind === "missing";
        const retryUntil = kind === "transient" ? retryAfterUntil(failure.retryAfter) : 0;
        if (retryUntil) earliest = Math.min(earliest, retryUntil);
        const loneIncomplete = configured.length === 1 && (phase === 'stream' || failure instanceof StreamIncompleteError);
        health.report(key, { startedAt, probeId, loneIncomplete, outcome: { kind, status: failure.status, retryUntil } });
      } else {
        neutral();
      }
      return kind;
    }

    attempted = true;
    const account = { accountId: target.account_id, provider: target.provider, upstreamModel: target.upstream_model };
    let ttfbMs: number | undefined;
    let sentAt: number | undefined;
    let upstreamError: string | undefined;
    let strippedParameters: string[] | undefined;
    const metrics: StreamMetrics | undefined = streamed ? {
      requestBytes:0, estimatedPromptTokens:promptTokens, bytesStreamed:0, durationMs:0,
    } : undefined;
    const finishAttempt = (status: number) => {
      if (sentAt === undefined) return;
      const latencyMs = Date.now() - sentAt;
      if (metrics) {
        metrics.durationMs = latencyMs;
        metrics.firstByteMs = ttfbMs;
        if (status === 499) { metrics.abortSide = 'client'; metrics.subtype = 'client_abort'; }
        if (status >= 400) console.warn(JSON.stringify({message:'stream_failure', ...logFields,status,...metrics}));
      }
      attempts.push({ accountId: target.account_id, latencyMs, status, stream:metrics && { ...metrics }, upstreamError, strippedParameters,
        ...(target.metadata?.tier==='free' || target.metadata?.promptPricePerM===0 && target.metadata.completionPricePerM===0 ? {free:true} : {}),
        ...(cooldownOverride ? { cooldownOverride } : {}) });
    };
    let counted = false;
    const diagnostics = {
      recentTtfbMs: state?.ttfb_ms,
      stripUnsupportedParameters: !!target.strip_unsupported,
      onSend() {
        if (streamed && !counted) streamedTargets++;
        counted = true;
        sentAt ??= Date.now();
      },
      onEndpointMismatch,
      onUpstreamResponse(_status: number, detail?: string) { upstreamError = detail || undefined; },
      onStripped(fields: string[]) { strippedParameters = fields; },
      onRetry(status: number) {
        finishAttempt(status);
        sentAt = ttfbMs = upstreamError = strippedParameters = undefined;
        if (metrics) {
          delete metrics.abortSide;
          delete metrics.subtype;
          delete metrics.firstByteMs;
        }
      },
    };
    const onTtfb = (ms: number) => { ttfbMs ??= ms; if (metrics) metrics.firstByteMs = ttfbMs; };
    const success = () => health.report(key, { startedAt, probeId, outcome: { kind: "success", ttfbMs: ttfbMs ?? 1 } });
    try {
      const adapter = await accountAdapter(env, target.account_id, target, meta.routerHop?.origin);
      const omitNone = providerInput.reasoning_effort === 'none' && target.metadata?.supportsReasoning === false;
      const call: ProviderCall = { input: omitNone ? { ...providerInput, reasoning_effort: undefined } : providerInput, upstreamModel: target.upstream_model, created, accountId: target.account_id,
        routerHop: meta.routerHop, nativeMessages: adapter.nativeMessages ? meta.nativeMessages : undefined,
        supportsReasoning: target.metadata?.supportsReasoning,
      };
      const transport = transportFor(await resolveTargetProxy(env, target, proxies));
      if (input.stream) {
        let finished = false;
        let tracking = false;
        return withSavedHeader(await executeProvider(adapter, limitCall(call, target, promptTokens), apiKey, signal, {
          transport,
          output: meta.output, ...diagnostics,
          onTtfb(ms) {
            onTtfb(ms);
            if (finished || !waitUntil) return;
            tracking = true;
            health.track(requestId, {
              requestId, keyId: routerKeyId ?? "", providerId: target.account_id, startedAt: Date.now(),
            });
          },
          stream: {
            metrics,
            keepAliveMs: Number(env.SSE_KEEP_ALIVE_MS),
            onFinish: (usage, failure, outputChars) => {
              finished = true;
              if (tracking) health.track(requestId,null);
              finishAttempt(failure?.status ?? 200);
              if (!failure) success();
              else if (failure.status === 499) neutral();
              else recordFailure(failure, "stream");
              record({
                ...account,
                httpStatus: failure?.status ?? 200,
                errorCode: failure ? (failure.status === 499 ? "client_disconnected" : STREAM_INCOMPLETE) : null,
                tokens: tokenCounts(usage, promptTokens, outputChars ?? 0),
              });
            },
          },
        }));
      }
      let totals: TokenCounts | undefined;
      let estimate = promptTokens;
      const onUsage = (value: UpstreamUsage | undefined, chars: number) => {
        const next = tokenCounts(value, estimate, chars);
        if (!totals) totals = next;
        else {
          totals.inputTokens += next.inputTokens;
          totals.completionTokens += next.completionTokens;
          totals.cachedTokens += next.cachedTokens;
          totals.cacheWriteTokens += next.cacheWriteTokens;
          totals.estimated ||= next.estimated;
        }
      };
      let response: Response;
      if (input.search === "auto") {
        const searchCall = call;
        response = await runSearchLoop(env as FirecrawlEnv, providerInput, new Set(searchTools.map((tool) => tool.function.name)), signal, (current) => {
          const tokens = current === searchCall.input ? promptTokens : promptRequirements(current).promptTokens;
          estimate = tokens;
          if (!fitsContext(target, current, tokens)) throw new UpstreamError(400, null, "context_length_exceeded");
          return executeProvider(adapter, limitCall({ ...searchCall, input: current }, target, tokens), apiKey, signal, { transport, onTtfb, onUsage, ...diagnostics });
        });
      } else {
        response = await executeProvider(adapter, limitCall(call, target, promptTokens), apiKey, signal, { transport, output: meta.output, onTtfb, onUsage, ...diagnostics });
      }
      finishAttempt(response.status);
      success();
      record({ ...account, httpStatus: response.status, errorCode: null, tokens: totals });
      return withSavedHeader(response);
    } catch (error) {
      if (signal.aborted) {
        neutral();
        if (streamed && sentAt !== undefined) {
          finishAttempt(499);
          record({...account,httpStatus:499,errorCode:'client_disconnected'});
        }
        return clientDisconnected();
      }
      if (error instanceof StreamIncompleteError) incomplete = { target, usage: error.usage };
      const failure = error instanceof UpstreamError ? error : new UpstreamError();
      const kind = recordFailure(failure, "initial");
      finishAttempt(failure.status);
      // Keep provider 400s caused by context out of the content-blocked aggregate.
      failures.push(kind === "context" || failure.code === "model_unavailable" ? 502 : failure.status);
      if (kind === "context") {
        const contextLength = target.metadata?.contextLength;
        if (contextLength !== undefined) {
          // Prefer larger windows without discarding lower-ranked or unmeasured targets.
          const pending = orderedTargets.splice(i + 1);
          const isLarger = (next: RouteTarget) => (next.metadata?.contextLength ?? 0) > contextLength;
          const normal = pending.filter(next => !overrides.has(next));
          orderedTargets.push(...normal.filter(isLarger), ...normal.filter(next => !isLarger(next)), ...pending.filter(next => overrides.has(next)));
        }
        continue;
      }
      if (kind === "client") {
        record({ ...account, httpStatus: failure.status, errorCode: "provider_rejected_request" });
        return errorResponse(failure.status, "provider_rejected_request", failure.status === 413
          ? "Request is too large for the upstream provider" : "Upstream provider rejected these chat parameters");
      }
      if (lastChance) break;
      if (kind === "other") lastChance = true;
    }
  }

  if (incomplete) {
    const { target, usage } = incomplete;
    record({
      accountId: target.account_id, provider: target.provider, upstreamModel: target.upstream_model,
      httpStatus: 502, errorCode: STREAM_INCOMPLETE, tokens: usage && tokenCounts(usage, promptTokens, 0),
    });
    return meta.output ? errorResponse(502, STREAM_INCOMPLETE, STREAM_INCOMPLETE_MESSAGE) : withSavedHeader(sseResponse(INCOMPLETE_FRAME));
  }
  const headers = Number.isFinite(earliest)
    ? { "Retry-After": String(Math.max(1, Math.ceil((earliest - Date.now()) / 1000))) }
    : undefined;
  if (!attempted) {
    const seconds = headers?.['Retry-After'];
    reason = !seconds ? 'Check provider credentials and enabled routes.'
      : configured.every(t => (snapshot.accounts.get(t.account_id)?.open_until ?? 0) > now)
        ? 'Provider credentials rejected. Reconnect the accounts in Providers.'
        : `Targets cooling down or being probed. Retry in ~${seconds}s.`;
  }
  if (failures.length && failures.every((status) => status === 429)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 429, errorCode: "rate_limit_exceeded" });
    return errorResponse(429, "rate_limit_exceeded", "All available providers are rate limited", { headers });
  }
  if (failures.length && failures.every((status) => status === 400)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 400, errorCode: "content_blocked" });
    return errorResponse(400, "content_blocked", "Content was blocked by the available upstream targets", { headers });
  }
  if (missingModel && failures.length && failures.every((status) => status === 404)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 404, errorCode: "model_not_found" });
    return errorResponse(404, "model_not_found", "No available upstream target serves this model", { headers });
  }
  if (!attempted) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 503, errorCode: "no_provider" });
    return errorResponse(503, "no_provider", "No provider is currently available", { headers });
  }
  if (failures.every((status) => status === 508)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 508, errorCode: "routing_loop" });
    return errorResponse(508, "routing_loop", "Upstream router loop detected");
  }
  if (failures.every((status) => status === 504)) {
    record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 504, errorCode: "upstream_timeout" });
    return errorResponse(504, "upstream_timeout", "Upstream requests timed out", { headers });
  }
  record({ accountId: null, provider: null, upstreamModel: null, httpStatus: 502, errorCode: "upstream_unavailable" });
  return errorResponse(502, "upstream_unavailable", "No provider completed the request", { headers });
}
