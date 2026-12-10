<script lang="ts">
  import { TOKEN_SAVER_LIMITS, type AdminConfig, type TokenSaverSettings, type UsageLogEntry } from "../../src/admin/contracts";
  import { saveTokenSaverSettings, type AccountTestResult } from "./api";
  import { formatLatency, formatNumber, formatRate, formatTime, formatUsd } from "./locale";
  import * as m from "./paraglide/messages.js";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import TopologyHero from "./TopologyHero.svelte";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    livePulse: boolean;
    header: HeaderProps;
    onTokenSaverSaved: (settings: TokenSaverSettings) => void;
  }

  let { config, testResults, livePulse, header, onTokenSaverSaved }: Props = $props();
  let selectedLog = $state<UsageLogEntry | null>(null);
  let savingSettings = $state(false);
  let settingsSaved = $state(false);
  let settingsError = $state("");
  const tokenSaverFields = [
    { key: "minSize", label: m.token_saver_min_size },
    { key: "recentCap", label: m.token_saver_recent_cap },
    { key: "oldCap", label: m.token_saver_old_cap },
  ] as const;

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (savingSettings) return;
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    const settings = {
      enabled: values.has("enabled"), minSize: Number(values.get("minSize")),
      recentCap: Number(values.get("recentCap")), oldCap: Number(values.get("oldCap")),
    };
    settingsSaved = false;
    settingsError = "";
    if (settings.oldCap > settings.recentCap) {
      settingsError = m.token_saver_cap_order();
      form.querySelector<HTMLInputElement>("[name=oldCap]")?.focus();
      return;
    }
    savingSettings = true;
    try {
      onTokenSaverSaved(await saveTokenSaverSettings(settings));
      settingsSaved = true;
    } catch (error) {
      settingsError = error instanceof Error ? error.message : m.token_saver_save_failed();
    } finally {
      savingSettings = false;
    }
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

<section class="endpoint-settings" aria-labelledby="endpoint-settings-title">
  <h2 id="endpoint-settings-title">{m.endpoint_settings_title()}</h2>
  <form class="skill-card" method="post" aria-labelledby="token-saver-title" onsubmit={saveSettings}
    oninput={() => { settingsSaved = false; settingsError = ""; }}>
    <div class="skill-card-head">
      <div>
        <h3 id="token-saver-title">{m.token_saver_title()}</h3>
        <p class="skill-desc">{m.token_saver_description()}</p>
      </div>
      <label class="token-saver-switch" for="token-saver-enabled">
        <input id="token-saver-enabled" name="enabled" type="checkbox" role="switch" {...{ switch: true }}
          checked={config.tokenSaver.enabled} disabled={savingSettings} />
        {m.token_saver_enabled()}
      </label>
    </div>
    <div class="token-saver-fields">
      {#each tokenSaverFields as { key, label } (key)}
        <div class="field">
          <label for={`token-saver-${key}`}>{label()}</label>
          <input id={`token-saver-${key}`} name={key} type="number" inputmode="numeric" step="1" required
            {...TOKEN_SAVER_LIMITS[key]} value={config.tokenSaver[key]} disabled={savingSettings} />
        </div>
      {/each}
    </div>
    <div class="token-saver-actions">
      <button class="button primary" type="submit" disabled={savingSettings}>
        {savingSettings ? m.common_saving() : m.token_saver_save()}
      </button>
      <span role="status" class="muted">{settingsSaved ? m.token_saver_saved() : ""}</span>
    </div>
    {#if settingsError}<p class="form-error" role="alert">{settingsError}</p>{/if}
  </form>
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

<style>
  .endpoint-settings { display: grid; gap: 0.75rem; }
  .endpoint-settings h2 { font-size: 1.125rem; font-weight: 500; }
  .token-saver-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.75rem; }
  .token-saver-fields input { font-size: max(16px, 1em); min-block-size: max(48px, 3rem); }
  .token-saver-switch, .token-saver-actions { display: flex; align-items: center; gap: 0.75rem; }
  .token-saver-actions { flex-wrap: wrap; }
  .token-saver-actions button, .token-saver-switch { min-block-size: max(48px, 3rem); }
  .token-saver-switch { cursor: pointer; }
  .token-saver-switch input {
    appearance: none;
    margin: 0;
    inline-size: 2.5rem;
    block-size: 1.375rem;
    border: 1px solid var(--control-border);
    border-radius: 1rem;
    background: radial-gradient(circle, var(--secondary) 0.4rem, transparent 0.45rem) left center / 1.25rem 100% no-repeat var(--paper);
    cursor: pointer;
  }
  .token-saver-switch input:checked {
    background-position: right center;
    background-color: var(--accent-pale);
    border-color: var(--accent-text);
  }
  @media (forced-colors: active) { .token-saver-switch input { appearance: auto; background: none; } }
</style>
