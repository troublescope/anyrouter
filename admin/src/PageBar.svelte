<script module lang="ts">
  export interface HeaderProps {
    liveEnabled: boolean;
    refreshing: boolean;
    notice?: string;
    onToggleLive: () => void;
    onRefresh: () => void;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import { RefreshCw } from "lucide-svelte";
  import Toast from "./Toast.svelte";
  import * as m from "./paraglide/messages.js";

  interface Props extends HeaderProps {
    title: string;
    description?: string;
    monitor?: boolean;
    meta?: Snippet;
    actions?: Snippet;
  }

  let {
    title,
    description,
    monitor = false,
    liveEnabled,
    refreshing,
    notice = "",
    onToggleLive,
    onRefresh,
    meta,
    actions,
  }: Props = $props();
</script>

<svelte:head><title>{title} | Anyrouter</title></svelte:head>
<header class="topbar" class:monitor>
  <div class="topbar-title-group">
    <div class="topbar-heading-row">
      <h1>{title}</h1>
      {#if meta}
        {@render meta()}
      {/if}
    </div>
    {#if description}<p class="topbar-sub">{description}</p>{/if}
  </div>
  <div class="topbar-actions">
    {#if actions}
      {@render actions()}
    {/if}
    {#if monitor}
    <button type="button" class="live-pill" aria-pressed={liveEnabled} onclick={onToggleLive}>
      <span class={`status-dot ${liveEnabled ? "ok" : ""}`}></span>
      <span>{liveEnabled ? m.common_live_15s() : m.common_paused()}</span>
    </button>
    <button type="button" class="button quiet icon-button" aria-label={refreshing ? m.common_syncing() : m.common_refresh()} disabled={refreshing} onclick={onRefresh}>
      <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
    {/if}
  </div>
</header>

{#if notice}
  <Toast message={notice} />
{/if}
