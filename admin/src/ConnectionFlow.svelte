<script lang="ts">
  import type { AdminConfig, TrafficData } from "../../src/admin/contracts";
  import { other, connectionFlow } from "./connection-flow";
  import { streamTrails, type Filter, type Side, type newDots } from "./traffic";
  import { formatNumber, formatLatency } from "./locale";
  import Modal from "./Modal.svelte";
  import * as m from "./paraglide/messages.js";

  let { data, config, dots, label, filter = $bindable(null), motion }: {
    data: TrafficData; config: AdminConfig; dots: ReturnType<typeof newDots>; label: (side:Side,id:string) => string;
    filter: Filter; motion: boolean;
  } = $props();
  const sides = ["keyId","providerId"] as const;
  let width = $state(110);
  let expanded = $state<Side>();
  let picked = $state<string>();
  const graph = $derived(connectionFlow(data, width || 110, filter));
  const current = $derived(graph.curves.find(l => l.id === picked));
  const trails = $derived(motion ? streamTrails(data) : []);
  const cooldown = $derived(new Set(config.accounts.filter(a => (a.cooldownUntilMs ?? 0)>Date.now()).map(a => a.id)));
  const name = (side:Side,id:string) => id === other ? m.traffic_more({count:graph.hidden[side].length}) : label(side,id);
  const avg = (n:{count:number; latency:number}) => n.count ? formatLatency(n.latency/n.count) : "—";
  const pair = (l:{keyId:string;providerId:string}) => `${name("keyId",l.keyId)} → ${name("providerId",l.providerId)}`;
  const details = (l:{count:number;errors:number;latency:number}) => `${m.traffic_count({count:l.count})} · ${m.dashboard_errors()} ${formatNumber(l.errors)} · ${m.dashboard_avg_latency()} ${avg(l)}`;
  function choose(side:Side,id:string) {
    picked = undefined;
    if (id === other) { expanded = side; return; }
    expanded = undefined;
    filter = filter?.side === side && filter.id === id ? null : {side,id};
  }
  function inspect(id:string) { picked = picked === id ? undefined : id; }
</script>

<svelte:window onkeydown={e => { if (e.key === "Escape" && !expanded) picked = undefined; }}/>
<div class="flow" style:height={`${graph.height}px`}>
  <button class="background" aria-label={m.traffic_clear()} onclick={() => { picked = undefined; filter = null; }}></button>
  {#each sides as side}
    {@const provider = side === "providerId"}
    <div class="nodes" class:left={!provider}>
      {#each graph[side] as node (node.id)}
        {@const cooling = provider && cooldown.has(node.id)}
        {@const failing = !cooling && node.errors/node.count >= .1}
        {@const slow = !cooling && !failing && node.latency/node.count >= 1500}
        {@const status = cooling ? m.status_cooldown() : failing ? m.status_failing() : slow ? m.status_slow() : m.health_healthy()}
        <button style:top={`${node.y}px`} title={name(side,node.id)}
          aria-pressed={node.id === other ? undefined : filter?.side === side && filter.id === node.id}
          aria-haspopup={node.id === other ? "dialog" : undefined} onclick={() => choose(side,node.id)}>
          <span class="heading">
            {#if provider}<i class:cooling class:failing class:slow title={status}></i>{/if}
            <span>{name(side,node.id)}</span>
            {#if provider && node.id !== other && (failing || slow)}<span class="badge" class:danger={failing} class:warn={slow}>{status}</span>{/if}
          </span>
          <small><span class="count">{formatNumber(node.count)}</span> {m.traffic_short()}{provider ? ` · ${avg(node)}` : ""}</small>
          {#if provider && motion}
            {#each dots.filter(d => d.failed && graph.curves.some(l => l.providerId === node.id && graph.connections.get(d.line) === l.id)) as d (d.id)}
              <span class="flash" style:animation-delay={`${d.delay+d.duration*.85}s`}></span>
            {/each}
          {/if}
        </button>
      {/each}
    </div>
    {#if !provider}
      <div class="center" bind:clientWidth={width}>
        <span class="visually-hidden" role="img" aria-label={`${m.traffic_count({count:graph.full.keyId.reduce((s,n) => s+n.count,0)})} · ${graph.curves.map(pair).join(", ")}`}></span>
        <svg class="wires" viewBox={`0 0 ${width || 110} ${graph.height}`} preserveAspectRatio="none" role="group" aria-label={m.traffic_links()}>
          {#each graph.curves as line (line.id)}
            {@const highlight = current ? line === current : filter && line[filter.side] === filter.id}
            {@const streaming = trails.some(t => graph.connections.get(t.line) === line.id)}
            {@const chipWidth = 14+formatNumber(line.count).length*7}
            <g opacity={highlight ? 1 : current || filter ? .24 : 1} color={highlight || streaming ? "var(--accent)" : "var(--muted)"}>
              <path class="curve" class:streaming d={line.path} fill="none" stroke="currentColor" stroke-width={line.thickness} opacity={highlight || streaming ? 1 : .4+line.share*.4}/>
              <path class="hit" role="button" tabindex="0" aria-label={`${pair(line)} · ${details(line)}`} aria-pressed={current === line}
                d={line.path} fill="none" stroke="transparent" stroke-width="22"
                onkeydown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inspect(line.id); } }} onclick={() => inspect(line.id)}/>
              <circle cx="0" cy={line.start} r="3" fill="currentColor"/><circle cx={width} cy={line.end} r="3" fill="currentColor"/>
              {#if (line.chip.visible || current === line) && chipWidth < width}
                <g transform={`translate(${line.chip.x} ${line.chip.y})`}>
                  <rect x={-chipWidth/2} y="-10" width={chipWidth} height="20" rx="10" fill="var(--surface)" stroke="var(--control-border)"/>
                  <text text-anchor="middle" dominant-baseline="central">{formatNumber(line.count)}</text>
                </g>
              {/if}
              {#each dots.filter(d => graph.connections.get(d.line) === line.id) as dot (dot.id)}
                <g class="pulse" class:failed={dot.failed} style:--motion={`path('${line.path}')`} style:--delay={`${dot.delay}s`} style:--duration={`${dot.duration}s`}>
                  {#each [2,1,0] as lag}<circle r={3.5-lag} style:--lag={lag} fill="currentColor"/>{/each}
                </g>
              {/each}
            </g>
          {/each}
        </svg>
      </div>
    {/if}
  {/each}
  {#if current}
    <button class="popover" class:bottom={current.chip.y < graph.height/2} onclick={() => picked = undefined}>
      <strong>{pair(current)} ×</strong>{details(current)}
    </button>
  {/if}
</div>
<ul class="visually-hidden" aria-label={m.traffic_links()}>
  {#each graph.full.lines as line}<li>{pair(line)} · {details(line)}</li>{/each}
</ul>
{#if expanded}
  {@const side = expanded}
  <Modal title={side === "keyId" ? m.sidebar_router_keys() : m.sidebar_providers()} description={m.traffic_other()} onClose={() => expanded = undefined}>
    {#each graph.hidden[side] as node}
      <button class="button" onclick={() => choose(side,node.id)}>{label(side,node.id)} · {formatNumber(node.count)}{side === "providerId" ? ` · ${avg(node)}` : ""}</button>
    {/each}
  </Modal>
{/if}

<style>
  .flow { position:relative; display:grid; grid-template-columns:min(27%,164px) minmax(0,1fr) min(38%,186px); margin-block:8px; }
  .flow button { border:0; background:transparent; color:var(--ink); cursor:pointer; font:600 13px var(--font-ui); border-radius:12px; }
  .background { position:absolute; inset:0; width:100%; height:100%; }
  .nodes,.center { position:relative; min-width:0; pointer-events:none; }
  .nodes button { position:absolute; transform:translateY(-50%); text-align:left; width:100%; height:44px; padding:0 8px; pointer-events:auto; border:1px solid var(--control-border); background:var(--surface-raised); }
  .nodes button:is(:hover,[aria-pressed=true]) { background:var(--accent-pale); color:var(--accent-text); border-color:var(--accent); }
  .heading { display:flex; gap:4px; align-items:center; }
  .heading span,small { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  small { display:block; font:11px var(--font-ui); font-variant-numeric:tabular-nums; color:var(--secondary); margin-top:2px; }
  i { flex:none; width:7px; height:7px; border-radius:50%; background:var(--ok); }
  i.failing { background:var(--danger); } i.slow { background:var(--warn); } i.cooling { background:var(--muted); }
  .badge { flex:none; font-size:10px; padding:1px 3px; margin-left:auto; }
  svg { display:block; width:100%; height:100%; position:absolute; overflow:visible; }
  .hit { pointer-events:stroke; cursor:pointer; }
  g:has(> .hit:is(:hover,:focus-visible)) > .curve { opacity:1; stroke:var(--accent); }
  text { font:500 11px var(--font-mono); fill:var(--ink); }
  .flow .popover { position:absolute; inset:4px 0 auto; margin:auto; width:fit-content; max-width:100%; padding:10px 14px; background:var(--surface); border:1px solid var(--control-border); font:12px var(--font-ui); overflow-wrap:anywhere; }
  .popover strong { display:block; margin-bottom:4px; }
  .flow .bottom { top:auto; bottom:4px; }
  .pulse { color:var(--accent); filter:drop-shadow(0 0 3px currentColor); }
  .pulse.failed { color:var(--danger); --end:94%; }
  .pulse circle { opacity:0; offset-path:var(--motion); }
  .flash { position:absolute; inset:-1px; border:2px solid var(--danger); border-radius:inherit; opacity:0; }
  @media (prefers-reduced-motion:no-preference) {
    .streaming { stroke-dasharray:5 5; animation:dash .6s linear infinite; }
    .pulse circle { animation:travel var(--duration) linear calc(var(--delay) + var(--lag)*.045s); }
    .flash { animation:flash .55s ease-out; }
  }
  @keyframes dash { to { stroke-dashoffset:-10; } }
  @keyframes flash { 15% { opacity:1; } }
  @keyframes travel { 0% { offset-distance:0%; opacity:0; } 4%,88% { opacity:calc(1 - var(--lag)*.32); } 100% { offset-distance:var(--end,100%); opacity:0; } }
</style>
