import type { AdminConfig, ComboTarget, ProviderAccount } from "../../src/admin/contracts";
import type { AccountTestResult } from "./api";
import { formatNumber } from "./locale";
import * as m from "./paraglide/messages.js";
import { CODING_RANKING, SMART_RANKING } from "./auto-combo-rankings";
import { getProviderHealth } from "./health";
import { accountPrefix, namesByPrefix } from "../../src/custom-models";

export type AutoPreset = "free" | "fastest" | "cheapest" | "smart" | "coding";

export interface AutoComboOptions {
  preset: AutoPreset;
  requireTools: boolean;
  requireVision: boolean;
  minContext: number;
}

export interface GeneratedRoute extends ComboTarget {
  reason: string;
}

interface Candidate {
  account: ProviderAccount;
  prefixedId: string;
  upstreamModel: string;
  contextLength?: number;
  promptPricePerM?: number;
  completionPricePerM?: number;
  isFree: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  latencyMs?: number;
  latencySource?: "logs" | "test";
  successRate?: number;
  rankIndex?: number;
}

function isFreeModel(upstreamModel: string, promptPrice?: number, completionPrice?: number): boolean {
  if (upstreamModel.toLowerCase().endsWith(":free")) return true;
  return promptPrice === 0 && (completionPrice === undefined || completionPrice === 0);
}

function findRankIndex(upstreamModel: string, list: string[]): number {
  const lower = upstreamModel.toLowerCase();
  const idx = list.findIndex((pattern) => lower.includes(pattern.toLowerCase()));
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

function formatContext(ctx?: number): string | null {
  if (!ctx) return null;
  return ctx >= 1000 ? m.auto_combo_context({ thousands: Math.round(ctx / 1000) }) : `${ctx} ctx`;
}

export function generateAutoCombo(
  config: AdminConfig,
  testResults: Record<string, AccountTestResult>,
  options: AutoComboOptions,
): { routes: GeneratedRoute[]; warning?: string } {
  const healthyAccounts = config.accounts.filter(
    (a) => getProviderHealth(a, testResults[a.id], config.recentLogs).health === "ok",
  );

  if (healthyAccounts.length === 0) {
    return { routes: [], warning: m.auto_combo_no_healthy() };
  }

  const byProvider = new Map<string, ProviderAccount[]>();
  const names = namesByPrefix(config.accounts);
  for (const acc of healthyAccounts) {
    const prefix = acc.prefix ?? accountPrefix(acc.provider, acc.custom);
    const list = byProvider.get(prefix) ?? [];
    list.push(acc);
    byProvider.set(prefix, list);
  }

  const candidates: Candidate[] = [];
  for (const prefixedId of config.discoveredModels) {
    const slash = prefixedId.indexOf("/");
    if (slash <= 0) continue;
    const provider = prefixedId.slice(0, slash);
    const modelName = prefixedId.slice(slash + 1);
    const accounts = byProvider.get(provider);
    if (!accounts?.length) continue;

    for (const account of accounts) {
      const model = account.custom?.models.find(({ id, alias }) => names.get(provider)?.get(alias ?? id) === modelName);
      if (account.custom && !model) continue;
      const upstreamModel = model?.id ?? modelName;
      const meta = model ? { contextLength: model.context_length, supportsTools: model.supports_tools,
        supportsVision: model.supports_vision, promptPricePerM: undefined, completionPricePerM: undefined }
        : config.modelMetadata?.[prefixedId];
      if (options.requireTools && meta?.supportsTools !== true) continue;
      if (options.requireVision && meta?.supportsVision !== true) continue;
      if (options.minContext > 0 && (!meta?.contextLength || meta.contextLength < options.minContext)) continue;
      const logMetric = config.providerMetrics?.[account.id];
      const test = testResults[account.id];
      const latencyMs = logMetric?.sampleCount
        ? logMetric.avgLatencyMs
        : test?.ok
          ? test.latencyMs
          : undefined;
      const latencySource = logMetric?.sampleCount ? "logs" : test?.ok ? "test" : undefined;
      const successRate = logMetric?.sampleCount ? logMetric.successRate : test?.ok ? 1 : undefined;

      const isFree = isFreeModel(upstreamModel, meta?.promptPricePerM, meta?.completionPricePerM);
      const rankIndex =
        options.preset === "smart"
          ? findRankIndex(upstreamModel, SMART_RANKING)
          : options.preset === "coding"
            ? findRankIndex(upstreamModel, CODING_RANKING)
            : undefined;

      candidates.push({
        account,
        prefixedId,
        upstreamModel,
        contextLength: meta?.contextLength,
        promptPricePerM: meta?.promptPricePerM,
        completionPricePerM: meta?.completionPricePerM,
        isFree,
        supportsTools: meta?.supportsTools,
        supportsVision: meta?.supportsVision,
        latencyMs,
        latencySource,
        successRate,
        rankIndex,
      });
    }
  }

  if (candidates.length === 0) {
    return {
      routes: [],
      warning: m.auto_combo_no_match(),
    };
  }

  candidates.sort((a, b) => {
    if (options.preset === "free") {
      if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
      const pa = (a.promptPricePerM ?? Number.MAX_SAFE_INTEGER) + (a.completionPricePerM ?? 0);
      const pb = (b.promptPricePerM ?? Number.MAX_SAFE_INTEGER) + (b.completionPricePerM ?? 0);
      if (pa !== pb) return pa - pb;
      return (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER);
    }
    if (options.preset === "fastest") {
      const la = a.latencyMs ?? Number.MAX_SAFE_INTEGER;
      const lb = b.latencyMs ?? Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      return (b.successRate ?? 0) - (a.successRate ?? 0);
    }
    if (options.preset === "cheapest") {
      if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
      const pa = a.promptPricePerM ?? Number.MAX_SAFE_INTEGER;
      const pb = b.promptPricePerM ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return (a.completionPricePerM ?? Number.MAX_SAFE_INTEGER) - (b.completionPricePerM ?? Number.MAX_SAFE_INTEGER);
    }
    // "smart" or "coding": use explicit config ranking first, then successRate, then latency
    const ra = a.rankIndex ?? Number.MAX_SAFE_INTEGER;
    const rb = b.rankIndex ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    if ((b.successRate ?? 0) !== (a.successRate ?? 0)) return (b.successRate ?? 0) - (a.successRate ?? 0);
    return (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER);
  });

  // Pick up to 3 targets, preferring distinct providers for meaningful fallback.
  const picked: Candidate[] = [];
  const usedProviders = new Set<string>();
  const usedKeys = new Set<string>();

  for (const c of candidates) {
    if (picked.length >= 3) break;
    if (usedProviders.has(c.account.provider)) continue;
    usedProviders.add(c.account.provider);
    usedKeys.add(`${c.account.id}:${c.upstreamModel}`);
    picked.push(c);
  }
  for (const c of candidates) {
    if (picked.length >= 3) break;
    const k = `${c.account.id}:${c.upstreamModel}`;
    if (usedKeys.has(k)) continue;
    usedKeys.add(k);
    picked.push(c);
  }

  const routes: GeneratedRoute[] = picked.map((c) => {
    const parts: string[] = [];
    if (options.preset === "smart" || options.preset === "coding") {
      parts.push(
        c.rankIndex !== undefined && c.rankIndex < Number.MAX_SAFE_INTEGER
          ? m.auto_combo_rank_n({ rank: c.rankIndex + 1 })
          : m.auto_combo_unranked(),
      );
    }
    if (c.isFree) parts.push(m.auto_combo_free());
    else if (c.promptPricePerM !== undefined) parts.push(m.auto_combo_price_in({ price: c.promptPricePerM }));
    const ctx = formatContext(c.contextLength);
    if (ctx) parts.push(ctx);
    if (c.latencyMs !== undefined) parts.push(m.auto_combo_latency({ ms: formatNumber(c.latencyMs), source: c.latencySource === "test" ? m.auto_combo_latency_test() : m.auto_combo_latency_logs() }));
    if (c.successRate !== undefined) parts.push(m.auto_combo_ok_percent({ percent: Math.round(c.successRate * 100) }));

    return {
      accountId: c.account.id,
      upstreamModel: c.upstreamModel,
      reason: parts.join(" · ") || "Healthy",
    };
  });

  return { routes };
}
