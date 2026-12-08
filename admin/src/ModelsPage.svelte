<script lang="ts">
  import { Copy, RefreshCw } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";

  interface Props {
    config: AdminConfig;
    refreshing?: boolean;
    onRefresh: () => Promise<void>;
    onCopyModel: (modelId: string) => void;
  }

  let { config, refreshing = false, onRefresh, onCopyModel }: Props = $props();

  let filter = $state("");
  let limit = $state(50);
  let copiedId = $state("");

  let filtered = $derived(
    config.discoveredModels.filter(
      (id) => !filter.trim() || id.toLowerCase().includes(filter.trim().toLowerCase()),
    ),
  );

  function copy(id: string) {
    copiedId = id;
    onCopyModel(id);
  }
</script>

<section class="workspace-section">
  <div class="section-heading">
    <div>
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <h2>Discovered models</h2>
        {#if config.staleProviders?.length}
          <span class="status-chip warn">Stale ({config.staleProviders.join(", ")})</span>
        {/if}
      </div>
      <p>Call any model directly with its provider prefix (KV cached 1h)</p>
    </div>
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
      <input
        type="search"
        class="model-search"
        bind:value={filter}
        placeholder="Filter models"
        aria-label="Filter discovered models"
      />
      <button type="button" class="button" disabled={refreshing} onclick={() => void onRefresh()}>
        <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
      </button>
    </div>
  </div>

  {#if filtered.length > 0}
    <ul class="rows model-list">
      {#each filtered.slice(0, limit) as modelId (modelId)}
        <li class="row model-row">
          <div class="row-content"><code>{modelId}</code></div>
          <div class="row-actions">
            <button type="button" class="button" onclick={() => copy(modelId)}>
              <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedId === modelId ? "Copied" : "Copy"}
            </button>
          </div>
        </li>
      {/each}
    </ul>
    {#if filtered.length > limit}
      <div class="model-more" style="display: flex; align-items: center; justify-content: space-between; gap: 12px;">
        <span class="hint">Showing {limit} of {filtered.length} matching models</span>
        <button type="button" class="button quiet" onclick={() => { limit += 50; }}>Show 50 more</button>
      </div>
    {/if}
  {:else}
    <p class="empty">
      {config.discoveredModels.length ? "No models match your filter." : "Connect an enabled provider to auto-discover models."}
    </p>
  {/if}
</section>
