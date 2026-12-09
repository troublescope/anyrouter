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
  import * as m from "./paraglide/messages.js";

  interface Props extends HeaderProps {
    title: string;
    description: string;
    meta?: Snippet;
    actions?: Snippet;
  }

  let {
    title,
    description,
    liveEnabled,
    refreshing,
    notice = "",
    onToggleLive,
    onRefresh,
    meta,
    actions,
  }: Props = $props();
</script>

<header class="topbar">
  <div class="topbar-title-group">
    <div class="topbar-heading-row">
      <h1>{title}</h1>
      {#if meta}
        {@render meta()}
      {/if}
    </div>
    <p class="topbar-sub">{description}</p>
  </div>
  <div class="topbar-actions">
    {#if actions}
      {@render actions()}
    {/if}
    <button type="button" class="live-pill" onclick={onToggleLive}>
      <span class={`status-dot ${liveEnabled ? "ok" : ""}`}></span>
      <span>{liveEnabled ? m.common_live_5s() : m.common_paused()}</span>
    </button>
    <button type="button" class="button" disabled={refreshing} onclick={onRefresh}>
      <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
      <span>{refreshing ? m.common_syncing() : m.common_refresh()}</span>
    </button>
  </div>
</header>

{#if notice}
  <p role="status" class="notice visible-notice">{notice}</p>
{/if}
