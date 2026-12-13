<script lang="ts">
  import type { AdminConfig, UsageLogEntry } from "../../src/admin/contracts";
  import type { AccountTestResult } from "./api";
  import { formatLatency, formatNumber, formatRate, formatTime, formatUsd } from "./locale";
  import { getProviderHealth, providerLabels, type ProviderHealth } from "./health";
  import * as m from "./paraglide/messages.js";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import type { PageId } from "./CommandPalette.svelte";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    livePulse: boolean;
    header: HeaderProps;
    onNavigate: (page: PageId) => void;
  }

  let { config, testResults, livePulse, header, onNavigate }: Props = $props();
  let selectedLog = $state<UsageLogEntry | null>(null);
  let statusFilter = $state<"all" | "errors">("all");
  let modelFilter = $state("");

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

  let accountHealth = $derived(
    config.accounts.map((account) => ({
      account,
      ...getProviderHealth(account, testResults[account.id], config.recentLogs),
    })),
  );
  let failingCount = $derived(accountHealth.filter((h) => h.health === "dead").length);
  let warnCount = $derived(accountHealth.filter((h) => h.health === "warn").length);

  let filteredLogs = $derived.by(() => {
    let logs = chronological;
    if (statusFilter === "errors") logs = logs.filter((l) => l.httpStatus >= 400);
    const q = modelFilter.trim().toLowerCase();
    if (q) logs = logs.filter((l) => (l.requestedModel + " " + (l.upstreamModel ?? "")).toLowerCase().includes(q));
    return logs;
  });

  function statusClass(status: number) {
    if (status >= 200 && status < 300) return "ok";
    if (status === 429) return "warn";
    return "dead";
  }

  const healthDotClass: Record<ProviderHealth, string> = {
    ok: "ok",
    warn: "warn",
    dead: "dead",
    off: "off",
  };
</script>

<PageHeader
  title={m.dashboard_title()}
  description={m.dashboard_description()}
  {...header}
/>

<div class="dashboard-stack">

  {#if config.accounts.length === 0}
    <section class="setup-checklist" aria-labelledby="setup-checklist-title">
      <h2 id="setup-checklist-title">{m.overview_setup_title()}</h2>
      <p class="hint">{m.overview_setup_sub()}</p>
      <ol class="setup-steps">
        <li>
          <span class="setup-step-num">1</span>
          <div class="setup-step-body">
            <h3>{m.overview_step1_title()}</h3>
            <p>{m.overview_step1_desc()}</p>
          </div>
          <button type="button" class="button primary" onclick={() => onNavigate("accounts")}>
            {m.providers_add_provider()}
          </button>
        </li>
        <li>
          <span class="setup-step-num">2</span>
          <div class="setup-step-body">
            <h3>{m.overview_step2_title()}</h3>
            <p>{m.overview_step2_desc()}</p>
          </div>
          <button type="button" class="button" onclick={() => onNavigate("keys")}>{m.setup_create_key()}</button>
        </li>
        <li>
          <span class="setup-step-num">3</span>
          <div class="setup-step-body">
            <h3>{m.overview_step3_title()}</h3>
            <p>{m.overview_step3_desc()}</p>
          </div>
          <button type="button" class="button" onclick={() => onNavigate("setup")}>{m.sidebar_agent_setup()}</button>
        </li>
      </ol>
    </section>
  {/if}

  {#if config.accounts.length > 0}
    <section class="panel-card health-strip" aria-label={m.overview_health_title()}>
      <div class="panel-header">
        <div>
          <h2>{m.overview_health_title()}</h2>
          <p>
            {#if failingCount === 0 && warnCount === 0}
              {m.overview_health_all_ok()}
            {:else}
              {m.dashboard_up_count({ up: formatNumber(connectedCount), total: formatNumber(config.accounts.length) })}
              {#if failingCount > 0} · <span class="mono danger-text">{m.overview_errors_count({ count: failingCount })}</span>{/if}
            {/if}
          </p>
        </div>
        <button type="button" class="button quiet" onclick={() => onNavigate("accounts")}>{m.sidebar_providers()}</button>
      </div>
      <ul class="health-list">
        {#each accountHealth as entry (entry.account.id)}
          <li class="health-item">
            <span class={`status-dot ${healthDotClass[entry.health]}`} aria-hidden="true"></span>
            <div class="health-item-body">
              <span class="health-item-name">{entry.account.label || providerLabels[entry.account.provider] || entry.account.provider}</span>
              <span class="health-item-provider">{providerLabels[entry.account.provider] ?? entry.account.provider}</span>
            </div>
            <span class={`badge ${entry.health === "ok" ? "active" : entry.health === "warn" ? "warn" : entry.health === "off" ? "" : "danger"}`}>{entry.label}</span>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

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

    <div class="stat-card">
      <div class="stat-head">
        <span class="stat-label">{m.dashboard_tokens_saved()}</span>
        <span class="stat-scope">{m.dashboard_total()}</span>
      </div>
      <div class="stat-main">
        <div class="stat-value">{formatNumber(config.usageSummary.savedTokensTotal)}</div>
        <div class="stat-sub">{m.dashboard_tokens_saved_today({ count: formatNumber(config.usageSummary.savedTokensToday) })}</div>
      </div>
    </div>
  </section>

  <section class="panel-card" aria-label={m.dashboard_aria_log()}>
    <div class="panel-header">
      <div>
        <h2>{m.dashboard_log_title()}</h2>
        <p>{m.dashboard_log_subtitle({ count: filteredLogs.length })}</p>
      </div>
      <div class="log-filters">
        <input
          type="search"
          class="log-filter-search"
          bind:value={modelFilter}
          placeholder={m.models_filter_placeholder()}
          aria-label={m.models_filter_aria()}
        />
        <div class="preset-pills" role="group" aria-label={m.overview_log_filter_all()}>
          <button
            type="button"
            class={`preset-btn${statusFilter === "all" ? " active" : ""}`}
            aria-pressed={statusFilter === "all"}
            onclick={() => { statusFilter = "all"; }}
          >
            {m.overview_log_filter_all()}
          </button>
          <button
            type="button"
            class={`preset-btn${statusFilter === "errors" ? " active" : ""}`}
            aria-pressed={statusFilter === "errors"}
            onclick={() => { statusFilter = "errors"; }}
          >
            {m.overview_log_filter_errors()}
          </button>
        </div>
        {#if selectedLog}
          <button type="button" class="button quiet" onclick={() => { selectedLog = null; }}>
            {m.dashboard_clear_trace()}
          </button>
        {/if}
      </div>
    </div>

    {#if filteredLogs.length > 0}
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
            {#each filteredLogs as entry (entry.requestId)}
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
        {#if config.recentLogs.length === 0}
          {m.dashboard_empty_log({ path: "/v1/chat/completions" })}
        {:else}
          {m.overview_empty_log_filtered()}
        {/if}
      </div>
    {/if}
  </section>
</div>

<style>
  .log-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .log-filter-search { min-block-size: max(40px, 2.5rem); inline-size: min(180px, 100%); }

  .setup-checklist {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 16px;
  }
  .setup-checklist h2 { font-size: 18px; font-weight: 500; }
  .setup-steps { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 8px; }
  .setup-steps li {
    display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    padding: 12px; border: 1px solid var(--line); border-radius: 10px;
    background: var(--paper);
  }
  .setup-step-num {
    flex: 0 0 auto;
    inline-size: 28px; block-size: 28px; border-radius: 999px;
    display: grid; place-items: center;
    background: var(--accent-pale); color: var(--accent-pale-ink);
    font-family: var(--font-mono); font-size: 14px; font-weight: 600;
  }
  .setup-step-body { flex: 1 1 200px; min-inline-size: 0; }
  .setup-step-body h3 { font-size: 14px; font-weight: 600; margin: 0; }
  .setup-step-body p { font-size: 13px; color: var(--muted); margin: 2px 0 0; }

  .health-list { list-style: none; margin: 0; padding: 8px 16px 12px; display: grid; gap: 4px; }
  .health-item {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 0;
    border-block-end: 1px solid var(--line);
  }
  .health-item:last-child { border-block-end: 0; }
  .health-item-body { flex: 1 1 0; min-inline-size: 0; display: grid; }
  .health-item-name { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .health-item-provider { font-size: 12px; color: var(--muted); }
  .badge.warn { background: var(--warn-pale); color: var(--warn-pale-ink); }
  .badge.danger { background: var(--danger-bg); color: var(--danger-bg-ink); }
  .status-dot.off { background: var(--muted); }
  .danger-text { color: var(--danger-text); }
</style>
