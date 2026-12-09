<script lang="ts">
  import type { AdminConfig, UsageLogEntry } from "../../src/admin/contracts";
  import type { AccountTestResult } from "./api";
  import { formatLatency, formatNumber, formatRate, formatTime, formatUsd } from "./locale";
  import * as m from "./paraglide/messages.js";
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
      ? formatRate((errorCount / config.usageSummary.totalRequests) * 100, 1)
      : formatRate(0, 1),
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
  title={m.dashboard_title()}
  description={m.dashboard_description()}
  {...header}
/>

<div class="dashboard-stack">
<TopologyHero {config} />

<section class="stats-grid" aria-label={m.dashboard_aria_telemetry()}>
  <div class="stat-card">
    <div class="stat-head">
      <span class="stat-label">{m.dashboard_requests()} · {m.dashboard_total()}</span>
      <span class="stat-scope">{m.dashboard_in_log({ count: formatNumber(chronological.length) })}</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{formatNumber(config.usageSummary.totalRequests)}</div>
      <div class="stat-sub">{m.dashboard_up_count({ up: formatNumber(connectedCount), total: formatNumber(config.accounts.length) })}</div>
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
      <span class="stat-label">{m.dashboard_avg_latency()}</span>
      <span class="stat-scope">{m.dashboard_last_count({ count: formatNumber(chronological.length) })}</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{formatLatency(config.usageSummary.avgLatencyMs)}</div>
      <div class="stat-sub">
        {chronological.length ? m.dashboard_last_latency({ latency: formatLatency(chronological[chronological.length - 1]!.latencyMs) }) : m.dashboard_no_samples()}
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
      <span class="stat-label">{m.dashboard_errors()}</span>
      <span class="stat-scope">HTTP ≥ 400</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{errorRate}%</div>
      <div class="stat-sub">{m.dashboard_failed_count({ count: errorCount })}</div>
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
      <span class="stat-label">{m.dashboard_est_spend()}</span>
      <span class="stat-scope">{m.dashboard_cached_percent({ percent: formatNumber(cacheHitRate) })}</span>
    </div>
    <div class="stat-main">
      <div class="stat-value">{formatUsd(config.usageSummary.totalCostUsdMicros)}</div>
      <div class="stat-sub">{m.dashboard_saved_amount({ amount: formatUsd(config.usageSummary.cacheSavingsUsdMicros) })}</div>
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

<section class="panel-card" aria-label={m.dashboard_aria_log()}>
  <div class="panel-header">
    <div>
      <h2>{m.dashboard_log_title()}</h2>
      <p>{m.dashboard_log_subtitle({ count: config.recentLogs.length })}</p>
    </div>
    {#if selectedLog}
      <button type="button" class="button quiet" onclick={() => { selectedLog = null; }}>
        {m.dashboard_clear_trace()}
      </button>
    {/if}
  </div>

  {#if config.recentLogs.length > 0}
    <div class="log-table-wrap">
      <table class="log-table">
        <thead>
          <tr>
            <th class="col-time">{m.dashboard_col_time()}</th>
            <th>{m.dashboard_col_model()}</th>
            <th>{m.dashboard_col_provider()}</th>
            <th class="num-col">{m.dashboard_col_latency()}</th>
            <th class="num-col col-tokens">{m.dashboard_col_tokens()}</th>
            <th class="num-col col-cost">{m.dashboard_col_cost()}</th>
            <th class="num-col">{m.dashboard_col_status()}</th>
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
                {entry.promptTokens !== null || entry.completionTokens !== null ? formatNumber(totalTok) : "—"}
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
      {m.dashboard_empty_log({ path: "/v1/chat/completions" })}
    </div>
  {/if}
</section>
</div>
