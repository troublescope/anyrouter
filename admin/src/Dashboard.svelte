<script lang="ts">
  import type { AdminConfig, UsageLogEntry } from "../../src/admin/contracts";
  import type { AccountTestResult } from "./api";
  import { formatLatency } from "./health";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import TopologyHero from "./TopologyHero.svelte";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    livePulse: boolean;
    header: HeaderProps;
  }

  let { config, testResults, livePulse, header }: Props = $props();
  let selectedLog = $state<UsageLogEntry | null>(null);

  function formatUsd(micros: number) {
    const usd = micros / 1_000_000;
    return usd > 0 && usd < 0.01 ? `$${usd.toFixed(5)}` : `$${usd.toFixed(2)}`;
  }

  function formatTime(unixSec: number) {
    return new Date(unixSec * 1000).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function sparkPoints(values: number[], width = 240, height = 36): string {
    if (values.length < 2) return `0,${height - 4} ${width},${height - 4}`;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    return values
      .map((v, i) => {
        const x = (i / (values.length - 1)) * width;
        const y = height - 4 - ((v - min) / span) * (height - 8);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }

  let chronological = $derived(config.recentLogs.toReversed());

  // Sparkline series derived strictly from real recentLogs
  let reqSeries = $derived.by(() => {
    if (chronological.length === 0) return [];
    if (chronological.length === 1) return [0, 1];
    const bucketCount = 12;
    const minTs = chronological[0]!.createdAt;
    const maxTs = chronological[chronological.length - 1]!.createdAt;
    const span = Math.max(1, maxTs - minTs);
    const buckets = new Array<number>(bucketCount).fill(0);
    for (const entry of chronological) {
      const idx = Math.min(bucketCount - 1, Math.floor(((entry.createdAt - minTs) / span) * (bucketCount - 1)));
      buckets[idx]! += 1;
    }
    return buckets;
  });
  let latencySeries = $derived(chronological.map((l) => l.latencyMs));
  let errorSeries = $derived(chronological.map((l) => (l.httpStatus >= 400 ? 1 : 0)));
  let spendSeries = $derived(chronological.map((l) => l.costUsdMicros ?? 0));

  let errorCount = $derived(
    Math.max(0, config.usageSummary.totalRequests - config.usageSummary.successRequests),
  );
  let errorRate = $derived(
    config.usageSummary.totalRequests
      ? ((errorCount / config.usageSummary.totalRequests) * 100).toFixed(1)
      : "0.0",
  );
  let cacheHitRate = $derived(
    config.usageSummary.promptTokens
      ? Math.round((config.usageSummary.cachedTokens / config.usageSummary.promptTokens) * 100)
      : 0,
  );
  let connectedCount = $derived(
    config.accounts.filter(
      (a) =>
        a.enabled &&
        a.credentialSource !== "missing" &&
        !(a.cooldownUntilMs && a.cooldownUntilMs > Date.now()),
    ).length,
  );

  function statusClass(status: number) {
    if (status >= 200 && status < 300) return "ok";
    if (status === 429) return "warn";
    return "dead";
  }
</script>

<PageHeader
  title="Control room"
  description="Live routing topology, telemetry sparklines, and request stream"
  {...header}
/>

<div class="dashboard-stack">
<TopologyHero {config} {testResults} {selectedLog} {livePulse} />

<section class="stats-grid" aria-label="Gateway telemetry">
  <div class="stat-card">
    <div class="stat-head">
      <span class="stat-label">Requests</span>
      <span class="stat-scope">{chronological.length} recent</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{config.usageSummary.totalRequests.toLocaleString()}</div>
      <div class="stat-sub">{connectedCount}/{config.accounts.length} up</div>
    </div>
    <svg class="sparkline" viewBox="0 0 240 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        fill="none"
        stroke="var(--accent-text)"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
        points={sparkPoints(reqSeries)}
      />
    </svg>
  </div>

  <div class="stat-card">
    <div class="stat-head">
      <span class="stat-label">Avg latency</span>
      <span class="stat-scope">last {chronological.length}</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{formatLatency(config.usageSummary.avgLatencyMs)}</div>
      <div class="stat-sub">
        {chronological.length ? `last ${formatLatency(chronological[chronological.length - 1]!.latencyMs)}` : "No samples"}
      </div>
    </div>
    <svg class="sparkline" viewBox="0 0 240 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        fill="none"
        stroke="var(--accent-text)"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
        points={sparkPoints(latencySeries)}
      />
    </svg>
  </div>

  <div class="stat-card">
    <div class="stat-head">
      <span class="stat-label">Errors</span>
      <span class="stat-scope">HTTP ≥ 400</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{errorRate}%</div>
      <div class="stat-sub">{errorCount} failed</div>
    </div>
    <svg class="sparkline" viewBox="0 0 240 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        fill="none"
        stroke={errorCount > 0 ? "var(--danger-text)" : "var(--muted)"}
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
        points={sparkPoints(errorSeries)}
      />
    </svg>
  </div>

  <div class="stat-card">
    <div class="stat-head">
      <span class="stat-label">Est. spend</span>
      <span class="stat-scope">{cacheHitRate}% cached</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{formatUsd(config.usageSummary.totalCostUsdMicros)}</div>
      <div class="stat-sub">saved {formatUsd(config.usageSummary.cacheSavingsUsdMicros)}</div>
    </div>
    <svg class="sparkline" viewBox="0 0 240 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        fill="none"
        stroke="var(--ok)"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
        points={sparkPoints(spendSeries)}
      />
    </svg>
  </div>
</section>

<section class="panel-card" aria-label="Live request log">
  <div class="panel-header">
    <div>
      <h2>Live request log</h2>
      <p>Latest {config.recentLogs.length} requests · tap a row to trace</p>
    </div>
    {#if selectedLog}
      <button type="button" class="button quiet" onclick={() => { selectedLog = null; }}>
        Clear trace
      </button>
    {/if}
  </div>

  {#if config.recentLogs.length > 0}
    <div class="log-table-wrap">
      <table class="log-table">
        <thead>
          <tr>
            <th class="col-time">Time</th>
            <th>Model</th>
            <th>Provider / Upstream</th>
            <th class="num-col">Latency</th>
            <th class="num-col col-tokens">Tokens</th>
            <th class="num-col col-cost">Cost</th>
            <th class="num-col">Status</th>
          </tr>
        </thead>
        <tbody>
          {#each config.recentLogs as entry (entry.requestId)}
            {@const totalTok = (entry.promptTokens ?? 0) + (entry.completionTokens ?? 0)}
            {@const isSelected = selectedLog?.requestId === entry.requestId}
            <tr
              class={isSelected ? "selected" : ""}
              onclick={() => { selectedLog = isSelected ? null : entry; }}
            >
              <td class="mono muted col-time">{formatTime(entry.createdAt)}</td>
              <td class="log-model-cell">
                <code class="log-model-code">{entry.requestedModel}</code>
                {#if entry.streamed}
                  <span class="status-chip log-chip-inline">SSE</span>
                {/if}
                <span class="log-mobile-meta mono">{formatTime(entry.createdAt)}</span>
              </td>
              <td class="log-provider-cell">
                <span>{entry.provider ?? "—"}</span>
                {#if entry.upstreamModel}
                  <span class="log-upstream">
                    {entry.upstreamModel}
                  </span>
                {/if}
              </td>
              <td class="num-col">{formatLatency(entry.latencyMs)}</td>
              <td class="num-col col-tokens">
                {entry.promptTokens !== null || entry.completionTokens !== null ? totalTok.toLocaleString() : "—"}
              </td>
              <td class="num-col col-cost">
                {entry.costUsdMicros !== null ? formatUsd(entry.costUsdMicros) : "—"}
              </td>
              <td class="num-col">
                <span class={`status-chip ${statusClass(entry.httpStatus)}`}>
                  {entry.httpStatus}{entry.errorCode ? ` · ${entry.errorCode}` : ""}
                </span>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="muted log-empty">
      No chat requests logged yet. Send a request to <code>/v1/chat/completions</code> to see live telemetry.
    </div>
  {/if}
</section>
</div>
