<script lang="ts">
  import type {ProviderAccount} from '../../src/admin/contracts';
  import type {Filter, rejections} from './traffic';
  import {providerLabels} from './health';
  import {intlLocale} from './locale';
  import Popover from './Popover.svelte';
  import * as m from './paraglide/messages.js';
  let {report, accounts, source, filter=$bindable(null), onManage}: {
    report:ReturnType<typeof rejections>; accounts:ProviderAccount[]; source:(id:string)=>string;
    filter:Filter; onManage?:()=>void;
  } = $props();
  let open = $state(false), strip = $state<HTMLButtonElement>();
  const date = new Intl.DateTimeFormat(intlLocale(),{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
  function reason(code:string) {
    if (code==='no_provider') return m.traffic_unavailable();
    if (code==='rate_limit_exceeded') return m.router_limit();
    if (code==='invalid_api_key') return m.router_auth();
    return code==='invalid_request' ? m.router_invalid() : code.replaceAll('_',' ');
  }
  function target(raw:string) {
    const slash = raw.indexOf('/');
    const prefix = raw.slice(0,slash);
    return slash<0 ? raw : `${Object.hasOwn(providerLabels,prefix)?providerLabels[prefix]:prefix} · ${raw.slice(slash+1)}`;
  }
  function hint(group:typeof report.groups[number]) {
    if (group.code==='no_provider' && group.targets.size===1) {
      const prefix = [...group.targets][0]!.split('/')[0];
      const candidates = accounts.filter(a=>a.enabled && (a.provider===prefix || a.prefix===prefix));
      const left = Math.min(...candidates.map(a=>a.cooldownUntilMs ?? 0))-Date.now();
      if (candidates.length && left>0) return m.router_cooling({provider:providerLabels[candidates[0]!.provider] ?? candidates[0]!.provider,minutes:Math.ceil(left/60000)});
    }
    return group.hint || m.traffic_check_provider();
  }
</script>
<button class="rejections" bind:this={strip} aria-expanded={open} aria-haspopup="dialog" onclick={()=>open=!open}>
  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M10 2 1 18h18L10 2ZM10 7v5m0 2v1"/></svg>
  <strong>{m.router_count({count:report.total})}</strong><span>{reason(report.groups[0]!.code)}</span><b aria-hidden="true">›</b>
</button>
{#if open && strip}
  <Popover anchor={strip} label={m.router_title()} close={()=>open=false}>
    <table>
      <caption>{m.router_title()}</caption>
      <thead><tr><th>{m.router_reason()}</th><th>{m.router_sources()}</th><th>{m.router_when()}</th></tr></thead>
      {#each report.groups as group}
        <tbody>
          <tr><td><button onclick={()=>{filter={side:'providerId',id:group.id,code:group.code};open=false;strip?.focus();}}>{reason(group.code)} · {group.count}</button></td>
          <td>{[...group.sources].map(source).join(', ')}<br/>{[...group.targets].map(target).join(', ') || '—'}</td>
          <td>{group.latest?date.format(group.latest*1000):'—'}</td></tr>
          <tr><td colspan="3">{hint(group)}</td></tr>
        </tbody>
      {/each}
    </table>
    {#if onManage}<button onclick={onManage}>{m.router_view()} →</button>{/if}
  </Popover>
{/if}
<style>
  button { cursor:pointer; border:0; background:none; font:inherit; text-align:start; color:var(--accent-text); min-height:44px; padding:0; }
  .rejections { display:flex; align-items:center; gap:8px; white-space:nowrap; width:100%; height:44px; padding:0 10px;
    background:var(--warn-pale); color:var(--warn-pale-ink); border-left:2px solid color-mix(in srgb,var(--danger) 65%,transparent); border-radius:7px; }
  strong,span { overflow:hidden; text-overflow:ellipsis; } strong { flex-shrink:0; max-width:72%; } svg { flex:none; } b { margin-left:auto; font-size:20px; }
  table { max-width:560px; border-collapse:collapse; text-align:start; font-size:12px; }
  caption { font-weight:600; text-align:start; padding-bottom:8px; }
  td,th { padding:4px; text-align:start; } tbody { border-bottom:1px solid var(--line); }
  tbody tr:first-child { position:relative; } td button::after { content:''; position:absolute; inset:0; }
  td[colspan] { color:var(--secondary); padding-bottom:10px; }
</style>
