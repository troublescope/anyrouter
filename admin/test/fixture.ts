import type { AdminConfig, TrafficData } from "../../src/admin/contracts";


export const empty: AdminConfig = {
  accounts: [], combos: [], keys: [], providers: ["openai", "openai-compatible"],
  firecrawlConfigured: false, tokenSaver: { enabled: true, minSize: 512, recentCap: 4096, oldCap: 2048 },
  recentLogs: [], discoveredModels: [], usageSummary: { totalRequests: 0, successRequests: 0, avgLatencyMs: 0,
    totalTokens: 0, cachedTokens: 0, promptTokens: 0, totalCostUsdMicros: 0, cacheSavingsUsdMicros: 0,
    savedTokensToday: 0, savedTokensTotal: 0 },
};
export const populated: AdminConfig = {
  ...empty, discoveredModels: ["openai/gpt-4o"],
  accounts: ["North", "South"].map((label, i) => ({ id: label, label, provider: "openai", enabled: true,
    credentialSource: i ? "missing" : "encrypted", hasProxy: false, cooldownUntilMs: null, cooldownStatus: null, needsReauth: false })),
  combos: [{ id: "default", enabled: true, strategy: "priority", routes: [{ accountId: "North", upstreamModel: "gpt-4o" }] }],
  keys: [{ id: "k", label: "Mobile", createdAt: 1700000000, expiresAt: null, revokedAt: null, allowedModels: null }],
  firecrawlConfigured: true, firecrawlKeys: [{ id: "f", label: "Search", masked: "••••1234", source: "encrypted" }],
  topology: { totalRequests: 2, successRate: 50, combos: ["default"],
    tokens: [{ keyId: "k", keyName: "Mobile", totalRequests: 2, successRate: 50, comboCounts: { default: 2 }, providerCounts: { openai: 2 } }],
    providers: [{ provider: "openai", label: "North", requestCount: 2, cooldownUntilMs: null }] },
  usageSummary: { ...empty.usageSummary, totalRequests: 9652, successRequests: 9640, avgLatencyMs: 234, totalCostUsdMicros: 5521000 },
  recentLogs: [200, 429].map((httpStatus, i) => ({ requestId: String(i), routerKeyId: i ? "Desktop" : "k", requestedModel: "default", accountId: i ? "South" : "North",
    upstreamModel: "gpt-4o", provider: "openai", httpStatus, errorCode: i ? "rate_limited" : null, streamed: true,
    latencyMs: i ? 1870 : 182, promptTokens: 12, completionTokens: 5, cachedTokens: null, costUsdMicros: null, savedChars: 0,
    savedTokens: 0, compressionFailures: 0, createdAt: 1700000000 - i })),
};
export const traffic: TrafficData = {
  size: 30, start: 1699996440, step: 120, events: [], logs: populated.recentLogs,
  rows: Array.from({ length: 30 }, (_, bucket) => {
    const count = 2 + (bucket*7 % 11);
    const north = bucket % 3 !== 0;
    const latency = count*(north ? 182 : 1870);
    return { bucket, count, errors: !north && bucket%2 === 0 ? 1 : 0, latency, providerLatency: latency,
      cost: count*3500, priced: count, saved: count*3, keyId: bucket%2 && north ? "k" : "Desktop", providerId: north ? "North" : "South", final: 1 };
  }),
};
