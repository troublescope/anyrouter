import type { AdminConfig, CreatedRouterKey, CustomProviderModel, RouterKey, TokenSaverSettings } from "../../src/admin/contracts";
import { clearAdminCache } from "./cache";
import type { TrafficData, TrafficRange } from "../../src/admin/contracts";
import type { CostStats, ModelPrice, PriceInput, SyncResult } from '../../src/admin/contracts';

export const loadCosts = (params: URLSearchParams) => request<CostStats>(`/costs?${params}`);
export const loadPrices = () => request<ModelPrice[]>('/pricing');
export const savePrice = (body: PriceInput) => request<void>('/pricing', { method: 'PUT', body });
export const removePrice = ({model_id,provider}: ModelPrice) =>
  request<void>(`/pricing?${new URLSearchParams({model_id,provider})}`, { method: 'DELETE' });
export const syncPrices = () => request<SyncResult[]>('/pricing/sync', { method: 'POST', body: {} });

export const loadTraffic = (range: TrafficRange, signal: AbortSignal, cursor?: number) =>
  request<TrafficData>(`/traffic?range=${range}`, { signal, cursor });
import * as m from "./paraglide/messages.js";

export class ApiError extends Error {
  status: number;
  retryAfterMs: number;
  constructor(message: string, status: number, retryAfterMs = 0) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function request<T>(path: string, { body, cursor, ...options }: { method?: string; body?: object; signal?: AbortSignal; cursor?: number } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/admin/api${path}`, {
      ...options,
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}), ...(cursor == null ? {} : {"X-Traffic-Cursor":String(cursor)}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin", cache: "no-store", redirect: "error",
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error(m.common_api_unreachable());
  }
  if (response.status === 401) {
    clearAdminCache();
  }
  if (!response.ok) {
    const data: { error?: { message?: string; param?: string } } | null = await response.json().catch(() => null);
    const message = data?.error?.message ?? m.common_request_failed({ status: response.status });
    const retryAfter = Number.parseInt(response.headers.get("Retry-After") ?? "", 10);
    const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
    throw new ApiError(data?.error?.param ? m.common_request_failed_param({ message, param: data.error.param }) : message, response.status, retryAfterMs);
  }
  return response.status === 204 ? undefined as T : response.json();
}

export const loadConfig = (signal?: AbortSignal, options?: { refresh?: boolean }) =>
  request<AdminConfig>(`/config${options?.refresh ? "?refresh=1" : ""}`, { signal });

export type SetupEndpoint = "/v1/responses" | "/v1/messages" | "/v1/chat/completions";

export async function testAgent(endpoint: SetupEndpoint, model: string, key: string, signal: AbortSignal) {
  const prompt = "Reply with ok.";
  const body = endpoint === "/v1/responses"
    ? { model, input: prompt, max_output_tokens: 32 }
    : { model, messages: [{ role: "user", content: prompt }], max_tokens: 32 };
  const response = await fetch(endpoint, {
    method: "POST", redirect: "error", credentials: "omit", signal,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json",
      ...(endpoint === "/v1/messages" ? { "anthropic-version": "2023-06-01" } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.error?.message || m.common_request_failed({ status: response.status }), response.status);
  const blocks = endpoint === "/v1/messages" ? data?.content : data?.output?.find?.((item: { type: string }) => item.type === "message")?.content;
  const reply = endpoint === "/v1/chat/completions" ? data?.choices?.[0]?.message?.content
    : blocks?.find?.((part: { type: string }) => part.type === (endpoint === "/v1/messages" ? "text" : "output_text"))?.text;
  if (typeof reply !== "string" || !reply.trim()) throw new ApiError(m.setup_empty_reply(), response.status);
  return { status: response.status, reply: reply.trim() };
}
export const saveAccount = (id: string | undefined, body: object) => request<{ id: string }>(
  id ? `/accounts/${encodeURIComponent(id)}` : "/accounts", { method: id ? "PATCH" : "POST", body },
);
export const fetchCustomModels = (body: object, signal: AbortSignal) =>
  request<{ models: CustomProviderModel[] }>("/accounts/fetch-models", { method: "POST", body, signal });
export const saveCombo = (id: string | undefined, body: object) => request<{ id: string }>(
  id ? `/combos/${encodeURIComponent(id)}` : "/combos", { method: id ? "PUT" : "POST", body },
);
export interface FreePiDeviceSession {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
  pollSecret?: string;
  flow: "device";
}

export interface FreePiConnectSession {
  sessionId: string;
  confirmCode: string;
  connectUrl: string;
  interval: number;
  expiresIn: number;
  pollSecret?: string;
  flow: "connect";
}

export type FreePiSession = FreePiDeviceSession | FreePiConnectSession;

export type FreePiPollResult =
  | { status: "complete"; accountId: string }
  | { status: "pending" }
  | { status: "slow_down"; interval?: number };

export interface AntigravitySession {
  url: string;
  state: string;
}

export const createKey = (body: object) => request<CreatedRouterKey>("/keys", { method: "POST", body });
export const updateKeyScope = (id: string, body: { allowedModels: string[] | null }) => request<{ key: RouterKey }>(`/keys/${encodeURIComponent(id)}`, { method: "PATCH", body });
export const updateKeyBudget = (id: string, body: Pick<RouterKey,'dailyUsd'|'monthlyUsd'|'budgetAction'>) =>
  request<void>(`/keys/${encodeURIComponent(id)}/budget`, {method:'PUT', body});
// Hard-delete of an already-revoked key (server answers 409 for active keys).
export const deleteKeyPermanently = (id: string) => request<void>(`/keys/${encodeURIComponent(id)}?permanent=true`, { method: "DELETE" });
export const clearRevokedKeys = () => request<{ deleted: number }>("/keys/clear-revoked", { method: "POST", body: {} });
export const startFreePiAuth = () => request<FreePiSession>("/freepi/connect", { method: "POST", body: {} });
export const startFreePiDeviceAuth = () => request<FreePiDeviceSession>("/freepi/device", { method: "POST", body: {} });
export const pollFreePiAuth = (body: object, signal?: AbortSignal) => request<FreePiPollResult>("/freepi/poll", { method: "POST", body, signal });
export const startAntigravitySession = () => request<AntigravitySession>("/antigravity/session", { method: "POST", body: {} });
export const pollAntigravityAuth = (body: object, signal?: AbortSignal) =>
  request<{ status: "complete"; accountId: string; email?: string }>("/antigravity/poll", { method: "POST", body, signal });
export interface AccountTestResult {
  checkedAt?: number;
  ok: boolean;
  status: number;
  latencyMs: number;
  modelCount: number;
  error?: string;
  details?: { requestBodies: string[]; strippedParameters?: string[]; errors?: string[] };
}

export const saveTokenSaverSettings = (body: TokenSaverSettings) =>
  request<TokenSaverSettings>("/settings/token-saver", { method: "PUT", body });
export const saveFirecrawlKey = (apiKey: string, label?: string) =>
  request<{ configured: boolean; count?: number }>("/settings/firecrawl", {
    method: "PUT",
    body: { apiKey, ...(label ? { label } : {}) },
  });
export const addFirecrawlKey = (label: string, apiKey: string) =>
  request<{ id: string; count: number }>("/settings/firecrawl/keys", {
    method: "POST",
    body: { label, apiKey },
  });
export const deleteFirecrawlKey = (id: string) =>
  request<void>(`/settings/firecrawl/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
export const clearFirecrawlKey = () => request<void>("/settings/firecrawl", { method: "DELETE" });
export const testAccount = (id: string, exact?: object) => request<AccountTestResult>(`/accounts/${encodeURIComponent(id)}/test`, { method: "POST", body: { request: exact } });
export interface ProviderModelSelection { id: string; enabled: boolean; custom: boolean }
export const fetchAccountModels = (id: string, signal?: AbortSignal, options?: { refresh?: boolean }) =>
  request<{ models: ProviderModelSelection[]; configured: boolean; catalogOk: boolean }>(
    `/accounts/${encodeURIComponent(id)}/models${options?.refresh ? "?refresh=1" : ""}`,
    { signal },
  );
export type SaveAccountModelsPayload = { enable: string[]; disable: string[] } | { models: { id: string; enabled: boolean }[] };
export const saveAccountModels = (id: string, payload: SaveAccountModelsPayload) =>
  request<{ ok: boolean; count: number; enabledCount: number }>(`/accounts/${encodeURIComponent(id)}/models`, { method: "PUT", body: payload });
export const resetAccountCooldown = (id: string, credentialsOnly = false) => request<{ ok: boolean }>(`/accounts/${encodeURIComponent(id)}/reset-cooldown${credentialsOnly ? '?scope=credentials' : ''}`, { method: "POST", body: {} });
export const remove = (resource: "accounts" | "combos" | "keys", id: string) => request<void>(`/${resource}/${encodeURIComponent(id)}`, { method: "DELETE" });
