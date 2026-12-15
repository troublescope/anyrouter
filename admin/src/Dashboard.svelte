<script lang="ts">
  import type { AdminConfig, TrafficData, TrafficRange } from "../../src/admin/contracts";
  import { formatLatency, formatNumber, formatRate, formatTime, formatUsd } from "./locale";
  import * as m from "./paraglide/messages.js";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";
  import type { PageId } from "./CommandPalette.svelte";
  import StatTile from "./StatTile.svelte";
  import FilterBar from "./FilterBar.svelte";
  import StepChecklist from "./StepChecklist.svelte";
  import EmptyState from "./EmptyState.svelte";
  import Traffic from "./Traffic.svelte";
  import RangeSwitch from "./RangeSwitch.svelte";
  import { chart, matches, type Filter } from "./traffic";
  import { rejected, unavailable } from '../../src/admin/contracts';

  let { config, header, onNavigate }: { config: AdminConfig; header: HeaderProps; onNavigate: (page: PageId) => void } = $props();
  let range = $state<TrafficRange>("1h");
  let data = $state.raw<TrafficData>();
  let filter = $state<Filter>(null);
  let errors = $state(false);
  let trace = $state<string | null>(null);
  let model = $state("");
  let refresh = $state(0);
  let failure = $state("");
  let recoverLog: (() => void) | undefined;
  $effect(() => {
    if (data && recoverLog) { recoverLog(); recoverLog = undefined; }
  });
  const summary = $derived.by(() => {
    try { return data && chart(data,filter,"status").summary; }
    catch { return undefined; }
  });
  const retry = () => refresh++;
  const tiles = $derived({
    loading: !data && !failure,
    state: failure || (data && !summary) ? "failed" as const : summary?.count ? "ready" as const : "empty" as const,
    error:failure, onRetry:retry,
  });
  const period = $derived(m.traffic_period({range}));
  const caption = (text:string) => filter ? `${m.traffic_filtered()} · ${text}` : text;
  const noCharge = $derived(summary && summary.count===summary.errors && !summary.cost);
  const labels = $derived(new Map(config.accounts.map(a => [a.id,a.label])).set(unavailable,m.traffic_unavailable()).set(rejected,m.traffic_rejected()));
  const logs = $derived(data?.logs.filter(entry => matches(entry,filter) && (!errors || entry.httpStatus >= 400) &&
    `${entry.requestedModel} ${entry.upstreamModel ?? ""}`.toLowerCase().includes(model.trim().toLowerCase())) ?? []);
</script>

<PageBar title={m.dashboard_title()} monitor {...header} onRefresh={() => { refresh++; header.onRefresh(); }}>
  {#snippet actions()}
    <RangeSwitch {range} change={value => { range = value; data = undefined; failure = ""; filter = null; trace = null; }}/>
  {/snippet}
</PageBar>
<div class="dashboard-stack">
  {#if filter}<button class="button scope-chip" onclick={() => filter = null}>{m.traffic_filtered()}: {filter.code ? m.router_title() : (filter.side === "providerId" ? labels.get(filter.id) : config.keys.find(k => k.id === filter?.id)?.label) || filter.id || m.traffic_unknown()} ×</button>{/if}
  {#if !config.accounts.length}<StepChecklist {onNavigate}/>{/if}
  <section class="stats-grid" aria-label={m.dashboard_aria_telemetry()}>
    <StatTile {...tiles} label={m.dashboard_requests()} value={summary?.count} caption={caption(period)}/>
    <StatTile {...tiles} label={m.dashboard_avg_latency()} value={summary?.count ? formatLatency(summary.latency/summary.count) : null} caption={caption(period)}/>
    <StatTile {...tiles} label={m.dashboard_errors()} value={summary?.count ? formatRate(100*summary.errors/summary.count)+"%" : null} caption={caption(`${m.dashboard_failed_count({count:summary?.errors ?? 0})} · Router ${summary?.routerErrors ?? 0}`)}/>
    <StatTile {...tiles} label={m.dashboard_est_spend()} value={noCharge ? formatUsd(0) : summary?.priced ? formatUsd(summary.cost) : '—'}
      caption={caption(noCharge ? m.traffic_no_charge() : !summary?.priced ? m.traffic_unpriced() : summary.free===summary.count ? m.model_free() : m.traffic_priced({count:formatNumber(summary.priced)}))}/>
  </section>
  <div class="scope">{summary?.saved ? `${period} · ${m.dashboard_tokens_saved()} ${formatNumber(summary.saved)}` : period}
  </div>
  {#key range}
    <Traffic {config} {range} {refresh} bind:failure bind:data bind:filter live={header.liveEnabled} onAgents={() => onNavigate("setup")} onManage={() => onNavigate("accounts")} />
  {/key}
  <section class="panel-card" aria-label={m.dashboard_aria_log()}>
    <div class="panel-header">
      <div><h2>{m.dashboard_log_title()}</h2>
        {#if summary}<span class="scope">{m.traffic_count({count: summary.count})} · {m.dashboard_failed_count({count:summary.errors})}</span>{/if}
      </div>
      <FilterBar bind:model bind:errors/>
    </div>
    <svelte:boundary onerror={(_,resetLog) => { recoverLog = resetLog; }}>
    {#snippet failed()}<p role="alert">{m.dashboard_tile_error()} <button onclick={retry}>{m.common_retry()}</button></p>{/snippet}
    {#if failure}<p role="alert">{failure} <button onclick={retry}>{m.common_retry()}</button></p>
    {:else if !data}<p role="status">{m.traffic_wait()}</p>{/if}
    {#each logs as entry (entry.requestId)}
      <button class="trace" aria-label={m.trace_label({model:entry.requestedModel})} aria-expanded={trace === entry.requestId}
        onclick={() => trace = trace === entry.requestId ? null : entry.requestId}>
        <code>{entry.requestedModel}</code>
        <span class={`status-chip ${entry.httpStatus < 400 ? "ok" : entry.terminalId ? "dead" : "warn"}`}>{entry.httpStatus >= 400 ? entry.terminalId ? 'Router ' : entry.httpStatus===499 ? 'Client ' : 'Upstream ' : ''}<span>{entry.httpStatus}</span></span>
        <span class="meta">{labels.get(entry.terminalId ?? entry.accountId ?? "") ?? entry.provider ?? "—"} · {formatTime(entry.createdAt)} · {formatLatency(entry.latencyMs)}
          {#if entry.attempts?.some(a=>a.cooldownOverride)} · {m.traffic_override()}{/if}
          {#if entry.reason}<br/>{entry.reason}{/if}
        </span>
      </button>
      {#if trace === entry.requestId}
        <div class="detail">
          {#if entry.endpointDetail || entry.errorCode}
            <div>{entry.endpointDetail ? m.endpoint_disabled() : entry.httpStatus === 429 ? m.rate_limited_label() : m.request_failed()} · {entry.endpointDetail ?? entry.errorCode}</div>
            <button class="button quiet" onclick={() => onNavigate('accounts')}>{m.sidebar_providers()} →</button>
          {/if}
          <code>{entry.requestId}</code> · {entry.keyName ?? "—"} · {entry.upstreamModel ?? "—"} {entry.streamed ? "SSE" : ""}<br/>
          {m.dashboard_col_tokens()} {entry.promptTokens ?? "—"} → {entry.completionTokens ?? "—"} · {m.dashboard_col_cost()} {entry.costUsdMicros == null ? "—" : formatUsd(entry.costUsdMicros)}
          {#each entry.attempts ?? [] as attempt}
            {@const s = attempt.stream}
            <div>{labels.get(attempt.accountId) ?? attempt.accountId} · {attempt.status} · {formatLatency(attempt.latencyMs)} {attempt.cooldownOverride ? m.traffic_override() : ''}
              {#if s}<br/>{s.abortSide ?? 'SSE'} {s.subtype ?? ''} · ↑{s.requestBytes} B (~{s.estimatedPromptTokens} tokens) · ↓{s.bytesStreamed} B · {s.durationMs} ms{/if}
              {#if attempt.strippedParameters?.length}<div>{m.provider_stripped()}: {attempt.strippedParameters.join(', ')}</div>{/if}
              {#if attempt.upstreamError}<details><summary>{m.provider_upstream_error()}</summary><code>{attempt.upstreamError}</code></details>{/if}
            </div>
          {/each}
          <button class="button quiet" onclick={() => trace = null}>{m.dashboard_clear_trace()}</button>
        </div>
      {/if}
    {:else}
      {#if data && !failure}<EmptyState text={data.logs.length ? m.overview_empty_log_filtered() : m.dashboard_empty_log({path:"/v1/chat/completions"})}/>{/if}
    {/each}
    </svelte:boundary>
  </section>
</div>
<style>
  .dashboard-stack { font-variant-numeric: tabular-nums; }
  .scope-chip { flex:none; justify-self:start; align-self:flex-start; max-width:100%; white-space:normal; overflow-wrap:anywhere; background:var(--accent-pale); color:var(--accent-pale-ink); }
  .stats-grid { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 16px; }
  .scope { color: var(--muted); font-size: 13px; }
  .panel-card { min-height: 0; flex: none; }
  .panel-header { padding: 16px; gap: 12px; }
  .panel-header h2 { font: 600 16px var(--font-ui); margin: 0 0 4px; }
  .trace { border: 0; border-bottom: 1px solid var(--line); background: transparent; display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 4px 12px; text-align: left; padding: 12px 16px; color: var(--ink); cursor: pointer; overflow-wrap: anywhere; }
  .trace:hover,.trace[aria-expanded=true] { background: var(--surface-raised); }
  .trace:focus-visible { outline-offset: -3px; }
  .meta { grid-column: 1/-1; color: var(--muted); font: 13px var(--font-ui); font-variant-numeric: tabular-nums; }
  .detail { overflow-wrap: anywhere; padding: 12px 16px; color: var(--secondary); font-size: 13px; line-height: 1.6; }
  @media (width >= 1080px) { .stats-grid { grid-template-columns: repeat(4,minmax(0,1fr)); } }
</style>
