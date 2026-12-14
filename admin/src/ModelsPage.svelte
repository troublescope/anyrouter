<script lang="ts">
  import { Copy, Layers3 } from "lucide-svelte";
  import type { AdminConfig, ModelMetadata } from "../../src/admin/contracts";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";
  import { providerLabels } from "./health";
  import { accountPrefix, namesByPrefix } from "../../src/custom-models";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    refreshing?: boolean;
    onRefresh: () => Promise<void>;
    onCopyModel: (modelId: string) => Promise<boolean>;
    onRouteModel: (modelId: string) => void;
  }

  let { config, header, refreshing = false, onRefresh, onCopyModel, onRouteModel }: Props = $props();

  let filter = $state("");
  let limit = $state(50);
  let copiedId = $state("");
  let capFilter = $state<"all" | "free" | "vision" | "tools" | "image" | "embedding">("all");

  const chips = [
    { id: "all", label: m.all_models() },
    { id: "free", label: m.model_free() },
    { id: "vision", label: m.models_cap_vision() },
    { id: "tools", label: m.models_cap_tools() },
    { id: "image", label: m.model_image() },
    { id: "embedding", label: "Embedding" },
  ] as const;

  let filtered = $derived(
    config.discoveredModels.filter((id) => {
      if (filter.trim() && !id.toLowerCase().includes(filter.trim().toLowerCase())) return false;
      const meta = config.modelMetadata?.[id];
      if (capFilter === "free") return meta?.tier === "free";
      if (capFilter === "vision") return meta?.supportsVision === true;
      if (capFilter === "tools") return meta?.supportsTools === true;
      if (capFilter === "image") return meta?.kind === "image" || meta?.supportsImageGen === true;
      if (capFilter === "embedding") return meta?.kind === "embedding";
      return true;
    }),
  );

  async function copy(id: string) {
    copiedId = await onCopyModel(id) ? id : "";
  }

  let names = $derived(namesByPrefix(config.accounts));
  function servedBy(modelId: string): string[] {
    const providers = new Set<string>();
    for (const account of config.accounts) {
      if (account.custom) {
        const prefix = accountPrefix(account.provider, account.custom);
        if (account.enabled && account.custom.models.some(({ id, alias }) => `${prefix}/${names.get(prefix)?.get(alias ?? id)}` === modelId)) providers.add(account.provider);
      } else if (account.enabled && modelId.startsWith(`${account.prefix ?? account.provider}/`)) {
        providers.add(account.provider);
      }
    }
    return [...providers];
  }

  function formatContext(n: number): string {
    const scaled = (v: number) => String(Math.round(v * 10) / 10);
    if (n >= 1_000_000) return `${scaled(n / 1_000_000)}M`;
    if (n >= 1_000) return `${scaled(n / 1_000)}k`;
    return String(n);
  }

  function metaSegments(meta: ModelMetadata): string[] {
    const segments: string[] = [];
    if (meta.tier === "free") segments.push(m.model_free());
    else if (meta.tier === "paid") segments.push(m.model_paid());
    if (meta.kind && meta.kind !== "chat") segments.push(meta.kind);
    if (meta.contextLength !== undefined) segments.push(`${m.models_ctx()} ${formatContext(meta.contextLength)}`);
    if (meta.promptPricePerM !== undefined || meta.completionPricePerM !== undefined) {
      const prompt = meta.promptPricePerM !== undefined ? `$${meta.promptPricePerM}` : "—";
      const completion = meta.completionPricePerM !== undefined ? `$${meta.completionPricePerM}` : "—";
      segments.push(`${prompt}/${completion} ${m.models_price_per_m()}`);
    }
    if (meta.supportsTools) segments.push(m.models_cap_tools());
    if (meta.supportsVision) segments.push(m.models_cap_vision());
    if (meta.supportsImageGen) segments.push(m.model_image());
    if (meta.supportsReasoning) segments.push(m.models_cap_reasoning());
    return segments;
  }
</script>

<PageBar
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
    <div class="model-filters" role="group" aria-label={m.models_filter_aria()} style="display: flex; flex-wrap: wrap; gap: 6px;">
      {#each chips as chip (chip.id)}
        <button
          type="button"
          class="chip"
          class:active={capFilter === chip.id}
          aria-pressed={capFilter === chip.id}
          onclick={() => { capFilter = capFilter === chip.id ? "all" : chip.id; limit = 50; }}
        >{chip.label}</button>
      {/each}
    </div>
    <button type="button" class="button quiet" disabled={refreshing} onclick={onRefresh}>{m.common_refresh()}</button>
    <input
      type="search"
      class="model-search"
      bind:value={filter}
      placeholder={m.models_filter_placeholder()}
      aria-label={m.models_filter_aria()}
    />
  {/snippet}
</PageBar>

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
            {#if servedBy(modelId).length > 0}
              <p class="hint">{m.models_served_by()} {servedBy(modelId).map((p) => providerLabels[p] ?? p).join(", ")}</p>
            {/if}
          </div>
          <div class="row-actions">
            <button type="button" class="button" onclick={() => onRouteModel(modelId)} aria-label={`${m.models_route_this()}: ${modelId}`}>
              <Layers3 size={16} strokeWidth={1.5} aria-hidden="true" /> {m.models_route_this()}
            </button>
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
