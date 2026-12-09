import type { ProviderAccount, UsageLogEntry } from "../../src/admin/contracts";
import type { AccountTestResult } from "./api";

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
  antigravity: "Antigravity",
};

export type ProviderHealth = "ok" | "warn" | "dead" | "off";

export function getProviderHealth(
  account: ProviderAccount,
  testResult?: AccountTestResult,
  recentLogs?: UsageLogEntry[],
): { health: ProviderHealth; label: string } {
  if (!account.enabled) return { health: "off", label: "Disabled" };
  if (account.credentialSource === "missing") return { health: "dead", label: "No key" };
  if (account.cooldownUntilMs && account.cooldownUntilMs > Date.now()) {
    const sec = Math.max(1, Math.ceil((account.cooldownUntilMs - Date.now()) / 1000));
    return { health: "dead", label: `Cooldown ${sec}s` };
  }
  if (testResult && !testResult.ok) return { health: "dead", label: `Error ${testResult.status}` };
  if (testResult && testResult.latencyMs >= 1500) return { health: "warn", label: `Slow ${formatLatency(testResult.latencyMs)}` };

  const latestForProvider = recentLogs?.find((l) => l.accountId !== undefined ? l.accountId === account.id : l.provider === account.provider);
  if (latestForProvider && latestForProvider.httpStatus >= 500) {
    return { health: "dead", label: `HTTP ${latestForProvider.httpStatus}` };
  }
  if (latestForProvider && latestForProvider.latencyMs >= 3000) {
    return { health: "warn", label: `Slow ${formatLatency(latestForProvider.latencyMs)}` };
  }
  return { health: "ok", label: testResult ? `Healthy ${formatLatency(testResult.latencyMs)}` : "Healthy" };
}

export function formatLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}
