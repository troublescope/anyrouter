<script lang="ts">
  import type { ProviderHealth } from "./health";
  import * as m from "./paraglide/messages.js";
  let { health, label, cooling }: { health: ProviderHealth; label: string; cooling: boolean } = $props();
</script>
{#if health === "warn" || health === "dead"}
  <span class="badge" class:warn={health === "warn"} class:danger={health === "dead"} title={label}>
    {cooling ? m.status_cooldown() : health === "warn" ? m.status_slow() : m.status_failing()}
  </span>
{/if}
