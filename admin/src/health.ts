import type { ProviderAccount, UsageLogEntry } from "../../src/admin/contracts";
import type { AccountTestResult } from "./api";
import { formatLatency } from "./locale";
import * as m from "./paraglide/messages.js";

export { formatLatency };

export const providerLabels: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  "openai-compatible": "OpenAI-compatible",
  "anthropic-compatible": "Anthropic-compatible",
  openrouter: "OpenRouter",
  agentrouter: "AgentRouter",
  opencode: "OpenCode Zen",
  freepi: "FreePi",
  fortytwo: "Fortytwo",
  megaseek: "MegaSeek",
  nvidia: "NVIDIA Build",
  numes: "Numes",
  pirouter: "PiRouter",
  xingchi: "Xingchi",
  jarvis: "Jarvis AI",
  antigravity: "Antigravity",
};

export type ProviderHealth = "ok" | "warn" | "dead" | "off" | "idle" | "degraded";

export function getProviderHealth(
  account: ProviderAccount,
  testResult?: AccountTestResult,
  recentLogs?: UsageLogEntry[],
): { health: ProviderHealth; label: string } {
  if (!account.enabled) return { health: "off", label: m.health_disabled() };
  if (account.credentialSource === "missing") return { health: "dead", label: m.health_no_key() };
  if (account.cooldownUntilMs && account.cooldownUntilMs > Date.now()) {
    const sec = Math.max(1, Math.ceil((account.cooldownUntilMs - Date.now()) / 1000));
    return { health: "dead", label: m.health_cooldown({ seconds: sec }) };
  }
  const latestForProvider = recentLogs?.find(l => l.accountId === account.id && !l.terminalId && l.httpStatus !== 499 && l.errorCode !== 'no_provider' && l.attempts?.length !== 0);
  if (testResult?.checkedAt && latestForProvider && latestForProvider.createdAt * 1000 > testResult.checkedAt) testResult = undefined;
  if (testResult && !testResult.ok) return { health: "dead", label: m.health_error_status({ status: testResult.status }) };
  if (testResult && testResult.latencyMs >= 1500) return { health: "warn", label: m.health_slow({ latency: formatLatency(testResult.latencyMs) }) };

  if (testResult) return { health: "ok", label: m.health_healthy_latency({ latency: formatLatency(testResult.latencyMs) }) };
  if (account.degraded) return {health:'degraded',label:m.providers_degraded()};
  if (!latestForProvider) return { health: "idle", label: m.no_data() };
  if (latestForProvider && latestForProvider.httpStatus >= 500) {
    return { health: "dead", label: m.health_http_status({ status: latestForProvider.httpStatus }) };
  }
  if (latestForProvider && latestForProvider.latencyMs >= 3000) {
    return { health: "warn", label: m.health_slow({ latency: formatLatency(latestForProvider.latencyMs) }) };
  }
  return { health: "ok", label: m.health_healthy() };
}
