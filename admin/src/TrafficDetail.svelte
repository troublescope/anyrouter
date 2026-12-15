<script lang="ts">
  import * as m from './paraglide/messages.js';
  let {title,text,target,reason,close,onManage}: {
    title?:string; text:string; target?:string; reason?:string; close?:()=>void; onManage?:()=>void;
  } = $props();
</script>
{#if close}
  <button onclick={close}>{title} ×</button><br/>{text}
  {#if target}<br/>{target}{/if}
  {#if reason}<br/>{reason} {#if onManage}<button onclick={onManage}>{m.sidebar_providers()} →</button>{/if}{/if}
{:else}
  <output>{text}</output>
{/if}
<style>
  button { min-height:44px; overflow-wrap:anywhere; border:0; background:transparent; color:var(--ink); cursor:pointer; font:600 13px var(--font-ui); }
  output { position:absolute; pointer-events:none; inset:0 auto auto 0; background:var(--surface); padding:8px; border:1px solid var(--line); border-radius:6px; font-size:12px; }
</style>
