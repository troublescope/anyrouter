<script lang="ts">
  import type { ProviderHealth } from "./health";
  let { health, label }: { health: ProviderHealth; label: string } = $props();
</script>
<span class={`status-dot ${health==='degraded'?'warn':health}`} role="img" aria-label={label} title={label}></span>
