<script lang="ts">
  import type { ProviderAccount } from "../../src/admin/contracts";
  import { formatLatency, type ProviderHealth } from "./health";
  import StatusDot from "./StatusDot.svelte";
  import StatusBadge from "./StatusBadge.svelte";
  import * as m from "./paraglide/messages.js";
  let { account, health, label, latency, detail }: { account: ProviderAccount; health: ProviderHealth; label: string; latency?: number; detail?: string | null } = $props();
</script>
<li>
  <StatusDot {health} {label}/>
  <span class="name" title={account.label}>{account.label}</span>
  <StatusBadge {health} {label} cooling={(account.cooldownUntilMs ?? 0) > Date.now()} />
  <span class="latency">{health === "off" ? label : latency == null ? "—" : formatLatency(latency)}</span>
  {#if detail}<details><summary>{m.endpoint_disabled()}</summary>{detail}</details>{/if}
</li>
<style>
  li { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-height: 48px; font-size: 14px; }
  li:not(:first-child) { border-block-start: 1px solid var(--line); }
  .name { min-width: 0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .latency { color: var(--secondary); text-align: end; font-size: 12px; min-width: 52px; }
  details { flex-basis: 100%; font-size: 12px; overflow-wrap: anywhere; }
</style>
