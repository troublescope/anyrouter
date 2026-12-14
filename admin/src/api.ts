import type { AdminConfig, CreatedRouterKey, CustomProviderModel, RouterKey, TokenSaverSettings } from "../../src/admin/contracts";
import { clearAdminCache } from "./cache";
import type { TrafficData, TrafficRange } from "../../src/admin/contracts";

export const loadTraffic = (range: TrafficRange, signal: AbortSignal) => request<TrafficData>(`/traffic?range=${range}`, { signal });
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

async function request<T>(path: string, { body, ...options }: { method?: string; body?: object; signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/admin/api${path}`, {
      ...options,
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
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
  details?: { requestBodies: string[] };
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
export const testAccount = (id: string) => request<AccountTestResult>(`/accounts/${encodeURIComponent(id)}/test`, { method: "POST", body: {} });
export interface ProviderModelSelection { id: string; enabled: boolean; custom: boolean }
export const fetchAccountModels = (id: string, signal?: AbortSignal, options?: { refresh?: boolean }) =>
  request<{ models: ProviderModelSelection[]; configured: boolean; catalogOk: boolean }>(
    `/accounts/${encodeURIComponent(id)}/models${options?.refresh ? "?refresh=1" : ""}`,
    { signal },
  );
export type SaveAccountModelsPayload = { enable: string[]; disable: string[] } | { models: { id: string; enabled: boolean }[] };
export const saveAccountModels = (id: string, payload: SaveAccountModelsPayload) =>
  request<{ ok: boolean; count: number; enabledCount: number }>(`/accounts/${encodeURIComponent(id)}/models`, { method: "PUT", body: payload });
export const resetAccountCooldown = (id: string) => request<{ ok: boolean }>(`/accounts/${encodeURIComponent(id)}/reset-cooldown`, { method: "POST", body: {} });
export const remove = (resource: "accounts" | "combos" | "keys", id: string) => request<void>(`/${resource}/${encodeURIComponent(id)}`, { method: "DELETE" });
