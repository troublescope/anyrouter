<script lang="ts">
  import { onMount } from "svelte";
  import type { AdminConfig, TrafficData, TrafficRange } from "../../src/admin/contracts";
  import { loadTraffic } from "./api";
  import { chart, includesRow, rejections, newDots, streamTrails, type Filter, type Side, type Split } from "./traffic";
  import Rejections from './Rejections.svelte';
  import Popover from './Popover.svelte';
  import ConnectionFlow from "./ConnectionFlow.svelte";
  import { rejected, unavailable, terminal } from '../../src/admin/contracts';
  import { formatNumber, formatLatency, formatRate, intlLocale } from "./locale";
  import * as m from "./paraglide/messages.js";
  import RangeSwitch from "./RangeSwitch.svelte";

  let { config, filter = $bindable(null), live = true, onAgents, onManage, refresh = 0, range = "1h", data = $bindable(), failure = $bindable("") }: {
    failure?: string;
    onManage?: () => void; refresh?: number; range?: TrafficRange; data?: TrafficData;
    config: AdminConfig; filter?: Filter; live?: boolean; onAgents: () => void;
  } = $props();
  let card: HTMLElement;
  let slider = $state<HTMLInputElement>();
  const report = $derived(data && rejections(data));
  let reset = $state<(() => void) | undefined>();
  let active = $state(false);
  let reduced = $state(false);
  let hidden = $state(document.hidden);
  let failures = $state(0);
  const delay = $derived([5,10,30,60][Math.min(3,Math.max(0,failures-1))]!);
  let retry = $state(0);
  let waiting = $state(false);
  let recoverChart: (() => void) | undefined;
  let split = $state<Split>("status");
  let selected = $state<number>();
  let dots = $state.raw<ReturnType<typeof newDots>>([]);
  // Keep the snapshot across visibility, motion and manual refresh changes.
  let cursor:number|undefined, previous:TrafficRange|undefined;
  const seen = new Set<string>();
  const names = $derived({ keyId: new Map(config.keys.map(k => [k.id,k.label])), providerId: new Map(config.accounts.map(a => [a.id,a.label])) });
  function label(side: Side, id: string) {
    if (id===unavailable) return m.traffic_unavailable();
    if (id===rejected) return m.traffic_rejected();
    return names[side].get(id) || id || m.traffic_unknown();
  }
  onMount(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    const sync = () => { hidden = document.hidden; active = visible && !hidden; reduced = media.matches; };
    const observer = new IntersectionObserver(entries => { visible = !!entries.at(-1)?.isIntersecting; sync(); });
    observer.observe(card);
    document.addEventListener("visibilitychange", sync);
    media.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      media.removeEventListener("change", sync);
    };
  });
  // Visibility gates background polling only. Overview tiles need the first
  // snapshot even when the diagram is below the fold.
  $effect(() => {
    if (!active || !live || waiting) return;
    const timer = setTimeout(() => retry++, delay*1000);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    void refresh;
    const current = range;
    if (previous !== current) { cursor = undefined; seen.clear(); dots = []; previous = undefined; }
    void retry;
    if (hidden) { waiting = false; return; }
    const controller = new AbortController();
    waiting = true;
    const timeout = setTimeout(() => {
      controller.abort();
      failure = m.traffic_error();
      failures++;
      waiting = false;
    },10000);
    async function update() {
      try {
        const next = await loadTraffic(current, controller.signal, cursor);
        if (controller.signal.aborted) return;
        if (!Array.isArray(next.rows) || !Array.isArray(next.logs) || !Array.isArray(next.events)) throw new Error(m.traffic_error());
        const batch = newDots(next.events, seen,next.logs);
        data = next;
        if (filter && !next.rows.some(row => includesRow(row,filter))) filter = null;
        failure = "";
        failures = 0;
        dots = previous === current && live && active ? batch : [];
        previous = current;
        cursor = next.cursor;
        recoverChart?.();
        recoverChart = undefined;
        // Cover overlapping snapshots and retries without retaining the entire session.
        while (seen.size>2000) seen.delete(seen.values().next().value!);
      } catch (error) {
        if (!controller.signal.aborted) {
          failure = error instanceof Error ? m.dashboard_failed_traffic({reason:error.message}) : m.traffic_error();
          failures++;
        }
      }
      clearTimeout(timeout);
      if (!controller.signal.aborted) waiting = false;
    }
    void update();
    return () => { clearTimeout(timeout); controller.abort(); };
  });

  const plot = $derived(data && chart(data, filter, split));
  const legend = $derived(split === "status" ? [m.traffic_ok(), m.dashboard_errors()] : [...(plot?.groups.map(id => label(split as Side,id)) ?? []), ...(plot?.other ? [m.traffic_other()] : [])]);
  function color(i: number) { return split === "status" && i === 1 ? "var(--danger)" : `color-mix(in srgb, var(--accent) ${100 - i*20}%, var(--surface))`; }
  const clock = new Intl.DateTimeFormat(intlLocale(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "short" });
  function stamp(time: number, detail = false) {
    return (range === "7d" || detail ? day.format(time*1000) : "") + (range !== "7d" || detail ? " " + clock.format(time*1000) : "");
  }
  const avg = (s: { count: number; latency: number }) => s.count ? formatLatency(s.latency/s.count) : "—";
  const tip = $derived(selected === undefined ? undefined : plot?.bars[selected]);
</script>

<section class="traffic" bind:this={card} aria-label={m.traffic_title()}>
  <header><h2>{m.traffic_title()}{filter ? ` · ${m.traffic_filtered()}` : ''}</h2>
    {#if reset}<button class="reset" title={m.traffic_reset()} aria-label={m.traffic_reset()} onclick={reset}>↺</button>{/if}
    {#if onManage}<button class="manage" onclick={onManage}>{m.traffic_manage()} →</button>
    {:else}<RangeSwitch {range} change={value => { range = value; data = undefined; failure = ""; failures = 0; filter = null; selected = undefined; }}/>{/if}
  </header>
  {#if failure}
    <p role="alert">{failure} <button onclick={() => retry++}>{m.common_retry()}</button></p>
    <p role="status">{!live || !active ? m.common_paused() : waiting ? m.traffic_wait() : m.dashboard_live_paused({seconds:delay})}</p>
  {/if}
  <svelte:boundary onerror={(_,resetChart) => { recoverChart = resetChart; }}>
  {#snippet failed()}<p role="alert">{m.dashboard_tile_error()} <button onclick={() => retry++}>{m.common_retry()}</button></p>{/snippet}
  {#if !data || !plot}
    {#if !failure}
    <p role="status">{m.traffic_wait()}</p>
    {/if}
  {:else if !data.rows.length && !streamTrails(data).length}
    <div class="empty-flow" aria-hidden="true"><span>{m.traffic_key()}</span><hr/><span>{m.traffic_provider()}</span></div>
    <p class="empty-copy">{m.traffic_none()} · <button class="link" onclick={onAgents}>{m.setup_title()} →</button></p>
  {:else}
    {#if report}
      <ConnectionFlow {data} {report} {dots} {label} {onManage} accounts={config.accounts} bind:reset bind:filter motion={live && active && !reduced} {reduced}/>
      {#if report.total}<Rejections {report} accounts={config.accounts} source={id=>label('keyId',id)} bind:filter {onManage}/>{/if}
    {/if}
    <div class="metrics">
      <div>{filter?.side === "providerId" && !terminal(filter.id) ? m.traffic_attempts() : m.dashboard_requests()}<b>{formatNumber(plot.summary.count)}</b></div>
      <div>{m.traffic_rate()}<b>{plot.summary.count ? formatRate(100*plot.summary.errors/plot.summary.count)+"%" : "—"}</b></div>
      <div>{m.dashboard_avg_latency()}<b>{avg(plot.summary)}</b></div>
      <div class="segments" role="group" aria-label={m.traffic_split()}>
        {#each ["status", "providerId", "keyId"] as mode}
          <button aria-pressed={split === mode} onclick={() => split = mode as Split}>{mode === "status" ? m.dashboard_col_status() : mode === "providerId" ? m.traffic_provider() : m.traffic_key()}</button>
        {/each}
      </div>
    </div>
    <div class="legend">{#each legend as name,i}<span><i style:background={color(i)}></i>{name}</span>{/each}</div>
    <div class="plot">
      <span class="maximum">{formatNumber(plot.max)}</span>
      <span class="maximum zero">0</span>
      <svg viewBox={`0 0 ${data.size*10} 100`} preserveAspectRatio="none" role="img" aria-label={`${m.traffic_count({count:plot.summary.count})}, ${m.dashboard_errors()} ${plot.summary.errors}, ${m.dashboard_avg_latency()} ${avg(plot.summary)}`}>
        {#each plot.bars as bar,i}
          {#each bar.segments as part,j}
            {@const h = Math.max(split === "status" && j === 1 ? 2 : 1,100*part.value/plot.max)}
            {#if part.value}<rect x={i*10+1} y={Math.min(100-h,100-100*part.end/plot.max)} width="8" height={h} fill={color(j)}/>{/if}
          {/each}
        {/each}
      </svg>
      <input bind:this={slider} type="range" min="0" max={data.size-1} value={selected ?? data.size-1} aria-label={m.traffic_time()}
        aria-valuetext={tip ? stamp(tip.time,true) : undefined} oninput={e => selected = e.currentTarget.valueAsNumber}
        onpointermove={e => { if (e.pointerType === "mouse") selected = Math.min(plot!.bars.length-1,Math.floor(e.offsetX/e.currentTarget.clientWidth*plot!.bars.length)); }}
        onpointerleave={e => { if (e.pointerType === "mouse" && !e.currentTarget.matches(":focus-visible")) selected = undefined; }}
        onpointerdown={e => selected = Math.max(0,Math.min(plot!.bars.length-1, Math.floor(e.offsetX / e.currentTarget.clientWidth * plot!.bars.length)))}
        onfocus={() => selected ??= plot!.bars.length-1} onblur={() => selected = undefined} onkeydown={e => { if (e.key === "Escape") selected = undefined; }}/>
      {#if tip && slider}
        <div class="cursor" style:left={`${((selected ?? 0)+.5)*100/data.size}%`}></div>
        <Popover anchor={slider} fraction={((selected ?? 0)+.5)/data.size} close={()=>selected=undefined}>
          <output>{clock.format(tip.time*1000)}-{clock.format((tip.time+data.step)*1000)} · {m.traffic_count({count:tip.count})} · {m.traffic_tip({errors:tip.errors,avg:tip.count?avg(tip):'-'})}</output>
        </Popover>
      {/if}
    </div>
    <div class="axis">{#each [0,.5,1] as fraction}<span>{stamp(data.start+fraction*data.step*data.size)}</span>{/each}</div>
  {/if}
  </svelte:boundary>
</section>

<style>
  .traffic { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px clamp(12px,2vw,24px); min-width: 0; container-type: inline-size; font-size: 13px; }
  header,.metrics,.legend,.axis { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  h2 { font-size: 16px; margin: 0 auto 0 0; }
  .empty-flow { display:flex; align-items:center; margin:36px 0 12px; color:var(--muted); }
  .empty-flow span { display:grid; place-items:center; border:1px solid var(--line); border-radius:12px; height:44px; width:32%; background:var(--surface-raised); }
  .empty-flow hr { flex:1; border:0; border-top:2px dashed var(--control-border); }
  .empty-copy { text-align:center; color:var(--muted); }
  button:not(.segments button) { cursor: pointer; font: inherit; background: transparent; color: var(--secondary); border: 0; border-radius: 8px; padding: 4px; overflow-wrap: anywhere; }
  header button.manage { color: var(--accent-text); }
  header button.reset { width:44px; height:44px; font-size:20px; }
  svg { display: block; width: 100%; height: 100%; min-height: 0; }
  i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); margin-right: 4px; }
  .axis, .legend, .metrics { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  .maximum.zero { top: auto; bottom: -5px; }
  .metrics { border-top: 1px solid var(--line); padding-top: 16px; margin-top: 8px; gap: 16px 4%; justify-content: flex-start; }
  b { display: block; color: var(--ink); font: 500 16px var(--font-mono); margin-top: 4px; }
  .segments { margin-left: auto; }
  .legend { justify-content: flex-start; margin: 16px 0 20px; }
  .plot { position: relative; height: 144px; margin-left: 32px; border-bottom: 1px solid var(--line); background: repeating-linear-gradient(to bottom, var(--line) 0 1px, transparent 1px 25%); }
  .maximum { position: absolute; right: calc(100% + 4px); top: -6px; font: 11px var(--font-mono); color: var(--muted); }
  .plot:has(:focus-visible) { outline: 2px solid var(--accent-text); }
  input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: crosshair; }
  .cursor { position: absolute; pointer-events: none; top: 0; }
  .cursor { border-left: 1px solid var(--ink); height: 100%; }
  .axis { font-family: var(--font-mono); margin: 8px 0 0 32px; }
  @container (width < 520px) {
    .metrics { justify-content: space-between; gap: 16px 4px; }
    .segments { width: 100%; }
  }
</style>
