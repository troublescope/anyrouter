<script lang="ts">
  import { onMount } from 'svelte';
  import type { TrafficData, ProviderAccount } from "../../src/admin/contracts";
  import { other, connectionFlow, snap, pillHeight, type Point, type Positions } from "./connection-flow";
  import { animation } from './flow-animation';
  import { streamTrails, type Filter, type Side, type newDots } from "./traffic";
  import { formatNumber, formatLatency } from "./locale";
  import Modal from "./Modal.svelte";
  import * as m from "./paraglide/messages.js";

  import type { rejections } from './traffic';
  import Popover from './Popover.svelte';
  import { providerLabels } from './health';
  let { data, report, dots, label, filter = $bindable(null), motion, reduced, onManage, reset = $bindable(), accounts = [] }: {
    report:ReturnType<typeof rejections>;
    accounts?: ProviderAccount[];
    reset?:()=>void;
    onManage?:()=>void;
    data: TrafficData; dots: ReturnType<typeof newDots>; label: (side:Side,id:string) => string;
    filter: Filter; motion: boolean; reduced:boolean;
  } = $props();
  const sides = ["keyId","providerId"] as const;
  let width = $state(320);
  let layer = $state<SVGGElement>(), debug = $state<HTMLElement>();
  let player = $state.raw<ReturnType<typeof animation>>();
  let pending = $state.raw<ReturnType<typeof newDots>>([]);
  onMount(() => {
    const controller = animation(layer!, batch => pending = batch, debug);
    player = controller;
    return controller.pause;
  });
  $effect(() => player?.layout(graph));
  $effect(() => player?.play(motion,reduced));
  $effect(() => player?.enqueue(dots));

  type Pill = Point & {key:string; w:number};
  let saved = $state.raw<Positions>({});
  $effect(() => {
    reset = Object.keys(saved).length ? () => save({}) : undefined;
    return () => { reset = undefined; };
  });
  let drag = $state<{node:Pill; name:string; pointer?:number; origin:Point; at?:Point}>();
  let announce = $state('');
  let suppress = false;
  const storage = $derived(`traffic-layout:${width<520?'small':'large'}`);
  $effect(() => {
    const key = storage;
    drag = undefined;
    saved = {};
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? '{}');
      if (value && typeof value==='object' && Object.values<Point>(value).every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y))) saved = value;
    } catch { /* Private browsing or invalid data: use auto layout. */ }
  });
  function save(positions:Positions) {
    saved = positions;
    try {
      if (Object.keys(saved).length) localStorage.setItem(storage,JSON.stringify(saved));
      else localStorage.removeItem(storage);
    } catch { /* Keep the in-memory layout. */ }
  }
  function finish(cancel=false) {
    if (!drag) return;
    if (!cancel && drag.at && (drag.at.x!==drag.node.x || drag.at.y!==drag.node.y)) save({...saved,[drag.node.key]:drag.at});
    announce = `${drag.name}: ${cancel ? m.traffic_cancel() : m.traffic_drop()}`;
    drag = undefined;
  }
  function move(x:number,y:number) {
    if (!drag) return;
    drag.at = snap({x,y},width-drag.node.w,graph.height-pillHeight);
    announce = `${drag.name}: ${drag.at.x}, ${drag.at.y}`;
  }
  function start(e:PointerEvent,node:Pill,title:string) {
    suppress = false;
    if (drag || e.button!==0 || !e.isPrimary || (e.pointerType==='touch' && !(e.target as Element).closest('.grip'))) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = {node,name:title,pointer:e.pointerId,origin:{x:e.clientX,y:e.clientY}};
  }
  function track(e:PointerEvent) {
    if (!drag || drag.pointer!==e.pointerId) return;
    const dx=e.clientX-drag.origin.x, dy=e.clientY-drag.origin.y;
    if (!drag.at && Math.hypot(dx,dy)<4) return;
    suppress = true;
    move(drag.node.x+dx,drag.node.y+dy);
  }
  function keyboard(e:KeyboardEvent,node:Pill,side:Side,id:string) {
    if (e.key==='f' && !drag) { choose(side,id); return; }
    if (drag?.pointer!==undefined) return;
    if (e.key===' ' || e.key==='Enter') {
      e.preventDefault();
      if (e.repeat) return;
      if (drag) finish();
      else {
        drag = {node,name:name(side,id),origin:node};
        announce = `${drag.name}: ${m.traffic_pick()}`;
      }
    } else if (drag && e.key.startsWith('Arrow')) {
      e.preventDefault();
      move(node.x+(e.key==='ArrowRight'?8:e.key==='ArrowLeft'?-8:0),node.y+(e.key==='ArrowDown'?8:e.key==='ArrowUp'?-8:0));
    }
  }
  let expanded = $state<Side>();
  let picked = $state<string>();
  let anchor = $state<Element>();
  let pill = $state<string>();
  const graph = $derived(connectionFlow(data,width || 320,filter,drag?.at ? {...saved,[drag.node.key]:drag.at} : saved,pending));
  const current = $derived(graph.curves.find(l => l.id === picked));
  function failure(id:string,key?:string) {
    const source = (k:string) => key===undefined || (key===other ? graph.hidden.keyId.some(n=>n.id===k) : key===k);
    const row = data.rows.findLast(r=>r.providerId===id && source(r.keyId) && r.errors);
    const raw = row?.target;
    const prefix = raw?.split('/')[0];
    const target = raw && raw!=='—' ? m.traffic_target({name:prefix && Object.hasOwn(providerLabels,prefix) && raw.includes('/') ? providerLabels[prefix]+' · '+raw.slice(prefix.length+1) : raw}) : '';
    const log = data.logs.find(l=>source(l.routerKeyId ?? '') && (l.attempts?.some(a=>a.accountId===id && a.status>=400) || l.accountId===id && l.httpStatus>=400));
    return {target,reason:row?.reason ?? log?.reason ?? m.traffic_check_provider()};
  }
  const trails = $derived(motion ? streamTrails(data) : []);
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
  function inspect(id:string,element:Element) { anchor=element; pill=undefined; picked = picked === id ? undefined : id; }
  const description = $derived(`${filter ? m.traffic_filtered()+' · ' : ''}${m.traffic_links()} · ${m.router_count({count:report.total})}`);
  const selectedSources = $derived(report.groups.find(group=>group.code===filter?.code)?.sources);
</script>

<svelte:window onkeydown={e => { if (e.key === "Escape" && !expanded) { picked = undefined; finish(true); } }}/>
<span class="visually-hidden" aria-live="polite">{announce}</span>
<span class="visually-hidden" id="flow-help">{m.traffic_move()}</span>
{#if import.meta.env.DEV && new URLSearchParams(location.search).get('debug')==='1'}<aside bind:this={debug}></aside>{/if}
<div class="flow" bind:clientWidth={width} style:height={`${graph.curves.length?graph.height:0}px`}>
  <button class="background" aria-label={m.traffic_clear()} onclick={() => { picked = undefined; filter = null; }}></button>
  {#each sides as side}
    {@const provider = side === "providerId"}
    <div class="nodes" class:left={!provider}>
      {#each graph[side] as node (node.id)}
        {@const rejected = provider ? 0 : node.id===other ? graph.hidden.keyId.reduce((sum,n)=>sum+(report.sources.get(n.id)??0),0) : report.sources.get(node.id)}
        {@const active = graph.curves.filter(l=>l[side]===node.id && (!filter || l[filter.side]===filter.id))}
        {@const related = !provider && selectedSources && (node.id===other ? graph.hidden.keyId.some(n=>selectedSources.has(n.id)) : selectedSources.has(node.id))}
        {@const degraded = provider && accounts.some(a=>a.id===node.id && a.degraded)}
        {@const failing = !degraded && node.errors/node.count >= .1}
        {@const slow = degraded || (!failing && node.latency/node.count >= 1500)}
        {@const status = degraded ? m.providers_degraded() : failing ? m.status_failing() : slow ? m.status_slow() : m.health_healthy()}
        {@const title = name(side,node.id)}
        <button class:dim={!!filter && !active.length && !related} style:top={`${node.y}px`} style:left={`${node.x}px`} style:width={`${node.w}px`} style:height={`${pillHeight}px`} {title}
          class:dragging={drag?.node.key===node.key && (!!drag.at || drag.pointer===undefined)} aria-describedby="flow-help"
          onpointerdown={e => start(e,node,title)} onpointermove={track}
          onpointerup={e => { if (drag?.pointer===e.pointerId) finish(); }}
          onlostpointercapture={e => { if (drag?.pointer===e.pointerId) finish(true); }}
          onblur={() => { if (drag?.node.key===node.key && drag.pointer===undefined) finish(true); }}
          onkeydown={e => keyboard(e,node,side,node.id)}
          aria-pressed={node.id === other ? undefined : filter?.side === side && filter.id === node.id}
          aria-haspopup={node.id === other ? "dialog" : undefined} onclick={e => { if (!suppress || !e.detail) { choose(side,node.id); anchor=e.currentTarget; pill=filter && node.id!==other ? title : undefined; } }}>
          <span class="grip" aria-hidden="true">⠿</span>
          <span class="heading">
            {#if provider}<i class:failing class:slow title={status}></i>{/if}
            <span>{title}</span>
            {#if rejected}<i class="failing" title={m.router_dot({count:rejected})}></i>{/if}
          </span>
          {#if !filter?.code}<small><span class="count">{formatNumber(filter && (filter.side!==side || !active.length) ? active.reduce((n,l)=>n+l.count,0) : node.count)}</span> {m.traffic_short()}{provider && !filter ? ` · ${avg(node)}` : ''}</small>{/if}
          {#if provider && node.id !== other && (failing || slow)}<span class="badge" class:danger={failing} class:warn={slow}>{status}</span>{/if}
        </button>
      {/each}
    </div>
    {#if !provider}
      <div class="center">
        <span class="visually-hidden" role="img" aria-label={`${description} · ${graph.curves.filter(l=>!filter || l[filter.side]===filter.id).map(pair).join(', ')}`}></span>
        <svg class="wires" role="group" aria-label={description}>
          {#each graph.curves as line (line.id)}
            {@const highlight = current ? line === current : filter && line[filter.side] === filter.id}
            {@const streaming = trails.some(t => graph.connections.get(t.line) === line.id)}
            {@const chipWidth = 14+formatNumber(line.count).length*7}
            <g opacity={highlight ? 1 : current || filter ? .24 : 1} color={line.errors ? 'var(--warn)' : highlight || streaming ? "var(--accent)" : "var(--muted)"}>
              <path class="curve" class:streaming d={line.path} fill="none" stroke="currentColor" stroke-width={line.thickness} opacity={highlight || streaming ? 1 : .4+line.share*.4}/>
              <path class="hit" role="button" tabindex="0" aria-label={`${pair(line)} · ${details(line)}`} aria-pressed={current === line}
                d={line.path} fill="none" stroke="transparent" stroke-width="22"
                onkeydown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inspect(line.id,e.currentTarget); } }} onclick={e => inspect(line.id,e.currentTarget)}/>
              <circle cx={line.a.x} cy={line.start} r="3" fill="currentColor"/><circle cx={line.b.x} cy={line.end} r="3" fill="currentColor"/>
              {#if line.chip.visible && (!filter || highlight) || current === line}
                <g transform={`translate(${line.chip.x} ${line.chip.y})`}>
                  <rect x={-chipWidth/2} y="-10" width={chipWidth} height="20" rx="10" fill="var(--surface)" stroke="var(--control-border)"/>
                  <text text-anchor="middle" dominant-baseline="central">{formatNumber(line.count)}</text>
                </g>
              {/if}
            </g>
          {/each}
          <g bind:this={layer} aria-hidden="true"></g>
        </svg>
      </div>
    {/if}
  {/each}
  {#if current && anchor}
    {@const info = failure(current.providerId,current.keyId)}
    {#await import('./TrafficDetail.svelte') then {default:Detail}}
      <Popover {anchor} label={pair(current)} close={()=>picked=undefined}>
        <Detail title={pair(current)} text={details(current)} target={info.target} reason={current.errors ? info.reason : ''} close={() => picked=undefined} {onManage}/>
      </Popover>
    {/await}
  {:else if filter && pill && anchor && !drag}
    <Popover {anchor} close={()=>pill=undefined}>{pill}</Popover>
  {/if}
</div>
<ul class="visually-hidden" aria-label={description}>
  {#each graph.full.lines as line}{#if !filter || line[filter.side]===filter.id}<li>{pair(line)} · {details(line)}</li>{/if}{/each}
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
  .flow { position:relative; margin-block:8px; }
  .flow button { border:0; background:transparent; color:var(--ink); cursor:pointer; font:600 13px var(--font-ui); border-radius:12px; }
  .background { position:absolute; inset:0; width:100%; height:100%; }
  .center { pointer-events:none; }
  .nodes button { position:absolute; z-index:1; text-align:left; padding:0 5px; border:1px solid var(--control-border); background:var(--surface-raised); }
  .nodes button.dragging { z-index:3; box-shadow:0 4px 14px #0003; border-color:var(--accent); cursor:grabbing; }
  .grip { float:right; display:grid; place-items:center; width:24px; height:36px; margin-right:-5px; touch-action:none; user-select:none; cursor:grab; color:var(--muted); font-size:17px; }
  aside { position:absolute; z-index:5; background:var(--surface); font:12px var(--font-mono); pointer-events:none; }
  .nodes button:is(:hover,[aria-pressed=true]) { background:var(--accent-pale); color:var(--accent-text); border-color:var(--accent); }
  .heading { display:flex; gap:4px; align-items:center; }
  .heading span { min-width:0; max-width:18ch; line-height:15px; overflow:hidden; overflow-wrap:anywhere; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; }
  .dim { opacity:.35; }
  .left .grip { width:16px; }
  small { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  small { display:block; font:11px var(--font-ui); font-variant-numeric:tabular-nums; color:var(--secondary); margin-top:2px; }
  i { flex:none; width:7px; height:7px; border-radius:50%; background:var(--ok); }
  i.failing { background:var(--danger); } i.slow { background:var(--warn); }
  .badge { flex:none; font-size:10px; padding:1px 3px; margin-left:auto; }
  svg { display:block; width:100%; height:100%; position:absolute; overflow:visible; }
  .hit { pointer-events:stroke; cursor:pointer; }
  g:has(> .hit:is(:hover,:focus-visible)) > .curve { opacity:1; stroke:var(--accent); }
  text { font:500 11px var(--font-mono); fill:var(--ink); }
  @media (prefers-reduced-motion:no-preference) {
    .streaming { stroke-dasharray:5 5; animation:dash .6s linear infinite; }
  }
  @keyframes dash { to { stroke-dashoffset:-10; } }
</style>
