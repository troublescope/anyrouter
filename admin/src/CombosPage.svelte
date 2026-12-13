<script lang="ts">
  import { ArrowDown, ArrowUp, ChevronDown, GripVertical, Plus } from "lucide-svelte";
  import type { AdminConfig, Combo } from "../../src/admin/contracts";
  import { remove, saveCombo, type AccountTestResult } from "./api";
  import ComboModal from "./ComboModal.svelte";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import TopologyHero from "./TopologyHero.svelte";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    header: HeaderProps;
    /** Bare model id passed from Models "Route" action; opens the create modal prefilled. */
    routeModel?: string;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, testResults, header, routeModel = "", onReload }: Props = $props();

  type Panel =
    | { type: "add" }
    | { type: "edit"; combo: Combo }
    | { type: "delete"; combo: Combo };

  let panel = $state<Panel | null>(null);
  let busy = $state(false);
  let deleteError = $state("");
  let topologyOpen = $state(false);
  let handledRouteModel = $state("");

  $effect(() => {
    if (routeModel && routeModel !== handledRouteModel && config.accounts.length > 0) {
      handledRouteModel = routeModel;
      panel = { type: "add" };
    }
  });

  let dragState = $state<{ comboId: string; fromIndex: number } | null>(null);
  let dragOver = $state<{ comboId: string; index: number } | null>(null);

  let accountLabels = $derived(new Map(config.accounts.map((a) => [a.id, a.label])));

  async function reorderComboRoute(combo: Combo, from: number, to: number) {
    if (from === to || busy) return;
    const nextRoutes = [...combo.routes];
    const [moved] = nextRoutes.splice(from, 1);
    if (!moved) return;
    nextRoutes.splice(to, 0, moved);

    busy = true;
    try {
      await saveCombo(combo.id, { enabled: combo.enabled, routes: nextRoutes });
      await onReload(m.combos_updated_priority({ id: combo.id }));
    } finally {
      busy = false;
    }
  }

  function moveComboRoute(combo: Combo, index: number, delta: -1 | 1) {
    void reorderComboRoute(combo, index, index + delta);
  }

  async function confirmDelete(combo: Combo) {
    if (busy) return;
    busy = true;
    deleteError = "";
    try {
      await remove("combos", combo.id);
      panel = null;
      await onReload(m.combos_deleted({ id: combo.id }));
    } catch (err) {
      deleteError = err instanceof Error ? err.message : m.combos_delete_failed();
    } finally {
      busy = false;
    }
  }
</script>

<PageHeader
  title={m.combos_title()}
  description={m.combos_description()}
  {...header}
>
  {#snippet actions()}
    <button
      type="button"
      class="button primary"
      disabled={config.accounts.length === 0}
      onclick={() => { panel = { type: "add" }; }}
    >
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> {m.combos_create()}
    </button>
  {/snippet}
</PageHeader>

<section class="workspace-section">

  {#if config.combos.length > 0 && (config.topology?.tokens.length ?? 0) > 0}
    <details class="topology-toggle" bind:open={topologyOpen}>
      <summary>
        <ChevronDown size={16} strokeWidth={1.5} class={topologyOpen ? "topology-chevron topology-chevron-open" : "topology-chevron"} aria-hidden="true" />
        {m.combos_topology_toggle()}
      </summary>
      <div class="topology-body">
        <TopologyHero {config} />
      </div>
    </details>
  {/if}

  {#if config.combos.length > 0}
    <ul class="rows">
      {#each config.combos as combo (combo.id)}
        <li class="row">
          <div class="row-content">
            <h3><code>{combo.id}</code></h3>
            {#if combo.routes.length > 0}
              <ol class="route-summary">
                {#each combo.routes as target, index (`${target.accountId}-${target.upstreamModel}`)}
                  <li
                    class={`route-drag-item${dragOver?.comboId === combo.id && dragOver.index === index ? " drag-over" : ""}`}
                    draggable={combo.routes.length > 1}
                    ondragstart={(e) => {
                      dragState = { comboId: combo.id, fromIndex: index };
                      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                    }}
                    ondragover={(e) => {
                      if (dragState?.comboId !== combo.id) return;
                      e.preventDefault();
                      dragOver = { comboId: combo.id, index };
                    }}
                    ondragleave={() => {
                      if (dragOver?.comboId === combo.id && dragOver.index === index) dragOver = null;
                    }}
                    ondrop={(e) => {
                      e.preventDefault();
                      if (dragState?.comboId === combo.id && dragState.fromIndex !== index) {
                        void reorderComboRoute(combo, dragState.fromIndex, index);
                      }
                      dragState = null;
                      dragOver = null;
                    }}
                    ondragend={() => {
                      dragState = null;
                      dragOver = null;
                    }}
                  >
                    {#if combo.routes.length > 1}
                      <GripVertical size={16} strokeWidth={1.5} class="muted route-grip" aria-hidden="true" />
                    {/if}
                    <span class="priority">{index + 1}</span>
                    <span>
                      {accountLabels.get(target.accountId) ?? m.combos_unknown_account()}
                      <span class="meta-divider"></span>
                      <code>{target.upstreamModel}</code>
                    </span>
                    {#if combo.routes.length > 1}
                      <span class="route-reorder-btns">
                        <button
                          type="button"
                          class="button quiet route-move-btn"
                          disabled={busy || index === 0}
                          aria-label={m.combos_move_up()}
                          onclick={() => moveComboRoute(combo, index, -1)}
                        >
                          <ArrowUp size={14} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          class="button quiet route-move-btn"
                          disabled={busy || index === combo.routes.length - 1}
                          aria-label={m.combos_move_down()}
                          onclick={() => moveComboRoute(combo, index, 1)}
                        >
                          <ArrowDown size={14} strokeWidth={1.5} aria-hidden="true" />
                        </button>
                      </span>
                    {/if}
                  </li>
                {/each}
              </ol>
            {:else}
              <p>{m.combos_no_targets()}</p>
            {/if}
          </div>
          <span class={`badge ${combo.enabled ? "active" : ""}`}>
            {combo.enabled ? m.combos_enabled() : m.combos_disabled()}
          </span>
          <div class="row-actions">
            <button type="button" class="button" onclick={() => { panel = { type: "edit", combo }; }}>
              {m.common_edit()}
            </button>
            <button type="button" class="button quiet-danger" onclick={() => { deleteError = ""; panel = { type: "delete", combo }; }}>
              {m.common_delete()}
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">
      {config.accounts.length ? m.combos_empty_with_accounts() : m.combos_empty_no_accounts()}
    </p>
  {/if}
</section>

{#if panel?.type === "add"}
  <ComboModal
    {config}
    {testResults}
    prefillModel={routeModel}
    onClose={() => { panel = null; }}
    onSaved={(msg) => { panel = null; void onReload(msg); }}
  />
{:else if panel?.type === "edit"}
  <ComboModal
    combo={panel.combo}
    {config}
    {testResults}
    onClose={() => { panel = null; }}
    onSaved={(msg) => { panel = null; void onReload(msg); }}
  />
{:else if panel?.type === "delete"}
  {@const target = panel.combo}
  <Modal
    title={m.combos_delete_title()}
    description={m.combos_delete_description({ id: target.id })}
    {busy}
    error={deleteError}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmDelete(target)}>
        {busy ? m.common_deleting() : m.common_delete()}
      </button>
    </div>
  </Modal>
{/if}

<style>
  .topology-toggle {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    margin-block-end: 16px;
    overflow: hidden;
  }
  .topology-toggle summary {
    display: flex; align-items: center; gap: 8px;
    padding: 12px 16px;
    font-size: 14px; font-weight: 500;
    cursor: pointer;
    list-style: none;
    min-block-size: 44px;
    box-sizing: border-box;
  }
  .topology-toggle summary::-webkit-details-marker { display: none; }
  .topology-chevron { transition: transform 140ms var(--ease); color: var(--muted); }
  .topology-chevron-open { transform: rotate(180deg); }
  .topology-body { border-block-start: 1px solid var(--line); padding: 8px; }

  .route-reorder-btns { display: inline-flex; gap: 2px; margin-inline-start: auto; }
  .route-move-btn { min-inline-size: 44px; min-block-size: 44px; padding: 0; }
  @media (hover: hover) {
    .route-reorder-btns { visibility: hidden; }
    .route-drag-item:hover .route-reorder-btns,
    .route-reorder-btns:focus-within { visibility: visible; }
  }
  .route-grip { display: none; }
  @media (hover: hover) { .route-grip { display: inline-block; } }
</style>
