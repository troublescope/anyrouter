<script lang="ts">
  import { Copy } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    refreshing?: boolean;
    onRefresh: () => Promise<void>;
    onCopyModel: (modelId: string) => void;
  }

  let { config, header, refreshing = false, onRefresh, onCopyModel }: Props = $props();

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

<PageHeader
  title="Discovered models"
  description="Call any model directly with its provider prefix (KV cached 1h)"
  {...header}
  {refreshing}
  onRefresh={() => void onRefresh()}
>
  {#snippet meta()}
    {#if config.staleProviders?.length}
      <span class="status-chip warn">Stale ({config.staleProviders.join(", ")})</span>
    {/if}
  {/snippet}
  {#snippet actions()}
    <input
      type="search"
      class="model-search"
      bind:value={filter}
      placeholder="Filter models"
      aria-label="Filter discovered models"
    />
  {/snippet}
</PageHeader>

<section class="workspace-section">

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
      <div class="model-more" style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;">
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
