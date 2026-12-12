<script lang="ts">
  import { Copy } from "lucide-svelte";
  import type { AdminConfig, ModelMetadata } from "../../src/admin/contracts";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import * as m from "./paraglide/messages.js";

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

  function formatContext(n: number): string {
    const scaled = (v: number) => String(Math.round(v * 10) / 10);
    if (n >= 1_000_000) return `${scaled(n / 1_000_000)}M`;
    if (n >= 1_000) return `${scaled(n / 1_000)}k`;
    return String(n);
  }

  function metaSegments(meta: ModelMetadata): string[] {
    const segments: string[] = [];
    if (meta.contextLength !== undefined) segments.push(`${m.models_ctx()} ${formatContext(meta.contextLength)}`);
    if (meta.promptPricePerM !== undefined || meta.completionPricePerM !== undefined) {
      const prompt = meta.promptPricePerM !== undefined ? `$${meta.promptPricePerM}` : "—";
      const completion = meta.completionPricePerM !== undefined ? `$${meta.completionPricePerM}` : "—";
      segments.push(`${prompt}/${completion} ${m.models_price_per_m()}`);
    }
    if (meta.supportsTools) segments.push(m.models_cap_tools());
    if (meta.supportsVision) segments.push(m.models_cap_vision());
    if (meta.supportsReasoning) segments.push(m.models_cap_reasoning());
    return segments;
  }
</script>

<PageHeader
  title={m.models_title()}
  description={m.models_description()}
  {...header}
  {refreshing}
  onRefresh={() => void onRefresh()}
>
  {#snippet meta()}
    {#if config.staleProviders?.length}
      <span class="status-chip warn">{m.models_stale({ providers: config.staleProviders.join(", ") })}</span>
    {/if}
  {/snippet}
  {#snippet actions()}
    <input
      type="search"
      class="model-search"
      bind:value={filter}
      placeholder={m.models_filter_placeholder()}
      aria-label={m.models_filter_aria()}
    />
  {/snippet}
</PageHeader>

<section class="workspace-section">

  {#if filtered.length > 0}
    <ul class="rows model-list">
      {#each filtered.slice(0, limit) as modelId (modelId)}
        <li class="row model-row">
          <div class="row-content">
            <code>{modelId}</code>
            {#if config.modelMetadata?.[modelId]}
              {@const segments = metaSegments(config.modelMetadata[modelId])}
              {#if segments.length}
                <p class="hint mono">{segments.join(" · ")}</p>
              {/if}
            {/if}
          </div>
          <div class="row-actions">
            <button type="button" class="button" onclick={() => copy(modelId)}>
              <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedId === modelId ? m.common_copied() : m.common_copy()}
            </button>
          </div>
        </li>
      {/each}
    </ul>
    {#if filtered.length > limit}
      <div class="model-more" style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;">
        <span class="hint">{m.models_showing({ shown: limit, total: filtered.length })}</span>
        <button type="button" class="button quiet" onclick={() => { limit += 50; }}>{m.models_show_more()}</button>
      </div>
    {/if}
  {:else}
    <p class="empty">
      {config.discoveredModels.length ? m.models_empty_filter() : m.models_empty_none()}
    </p>
  {/if}
</section>
