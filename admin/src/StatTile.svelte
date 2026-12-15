<script lang="ts">
  import { formatNumber } from "./locale";
  import * as m from "./paraglide/messages.js";
  let { label, value, caption = "", samples = [], loading = false, state = "ready", error = "", onRetry = () => {} }: {
    label: string; value?: number | string | null; caption?: string; samples?: number[]; loading?: boolean;
    state?: "ready" | "empty" | "failed"; error?: string; onRetry?: () => void;
  } = $props();
  let display = $derived(typeof value === "number" ? formatNumber(value) : value ?? "—");
  let min = $derived(Math.min(...samples));
  let range = $derived(Math.max(1, Math.max(...samples) - min));
</script>
<section class="stat-card" aria-label={label} aria-busy={loading}>
  <span class="stat-label">{label}</span>
  {#if loading}<span class="skeleton"></span>{:else if state === "failed"}<span role="alert">{error || m.dashboard_tile_error()} <button class="button quiet" onclick={onRetry}>{m.common_retry()}</button></span>
  {:else if state === "empty"}<span class="stat-sub">{m.dashboard_no_traffic_range()}</span>
  {:else}
    <strong class="stat-value" class:compact={display.length > 9} title={display}>{display}</strong>
    <span class="stat-sub" title={caption}>{value == null ? m.no_data() : caption}</span>
    {#if samples.length > 1}
      <svg class="sparkline" viewBox="0 0 240 36" preserveAspectRatio="none" aria-hidden="true">
        <polyline fill="none" stroke="var(--accent-text)" stroke-width="2" vector-effect="non-scaling-stroke"
          points={samples.map((v,i) => `${240*i/(samples.length-1)},${32-28*(v-min)/range}`).join(" ")} />
      </svg>
    {/if}
  {/if}
</section>
<style>
  .stat-card { padding: var(--space-3); gap: var(--space-1); border-radius: var(--radius-lg); }
  .stat-value { font-size: var(--type-page); line-height: 1.25; letter-spacing: -.03em; font-weight: 600; }
  .stat-value.compact { font-size: 18px; }
  .stat-label, .stat-value { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .stat-sub { white-space:normal; overflow-wrap:anywhere; }
  .skeleton { height: 40px; }
  @media (min-width: 1080px) { .stat-value:not(.compact) { font-size: var(--type-stat); } .stat-card { padding: var(--space-4); } }
</style>
