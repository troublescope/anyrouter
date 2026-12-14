<script lang="ts">
  import { Ellipsis } from "lucide-svelte";
  import * as m from "./paraglide/messages.js";
  let { label, action }: { label: string; action: () => void } = $props();
  const id = $props.id();
  let menu = $state<HTMLDivElement>();
</script>
{#if "popover" in HTMLElement.prototype}
<button class="button icon-button quiet" type="button" aria-label={m.more_actions()} popovertarget={id}><Ellipsis size={18}/></button>
<div popover="auto" {id} bind:this={menu}>
  <button type="button" class="button quiet-danger" onclick={() => { menu?.hidePopover(); action(); }}>{label}</button>
</div>
{:else}
  <button type="button" class="button quiet-danger" onclick={action}>{label}</button>
{/if}
<style>
  div { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 6px; margin: 0; inset: 92px 16px auto auto; }
  @supports (anchor-name: --action) {
    .icon-button { anchor-name: --action; }
    div { position-anchor: --action; top: anchor(bottom); right: anchor(right); position-try-fallbacks: flip-inline, flip-block; }
  }
</style>
