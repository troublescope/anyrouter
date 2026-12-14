<script lang="ts">
  import type { TrafficRange } from "../../src/admin/contracts";
  import * as m from "./paraglide/messages.js";
  let { range, change }: { range: TrafficRange; change: (r: TrafficRange) => void } = $props();
</script>
<div class="segments" role="group" aria-label={m.traffic_range()}>
  {#each ["1h", "24h", "7d"] as option}
    <button aria-pressed={option === range} onclick={() => { if (range !== option) change(option as TrafficRange); }}>{option}</button>
  {/each}
</div>
