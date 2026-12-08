<script lang="ts">
  import { GripVertical, Plus } from "lucide-svelte";
  import type { AdminConfig, Combo } from "../../src/admin/contracts";
  import { remove, saveCombo, type AccountTestResult } from "./api";
  import ComboModal from "./ComboModal.svelte";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, testResults, header, onReload }: Props = $props();

  type Panel =
    | { type: "add" }
    | { type: "edit"; combo: Combo }
    | { type: "delete"; combo: Combo };

  let panel = $state<Panel | null>(null);
  let busy = $state(false);
  let deleteError = $state("");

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
      await onReload(`Updated fallback priority for ${combo.id}.`);
    } finally {
      busy = false;
    }
  }

  async function confirmDelete(combo: Combo) {
    if (busy) return;
    busy = true;
    deleteError = "";
    try {
      await remove("combos", combo.id);
      panel = null;
      await onReload(`Deleted combo ${combo.id}.`);
    } catch (err) {
      deleteError = err instanceof Error ? err.message : "Failed to delete combo.";
    } finally {
      busy = false;
    }
  }
</script>

<PageHeader
  title="Model combos"
  description="Configure fallback aliases and drag route targets to reorder priority"
  {...header}
>
  {#snippet actions()}
    <button
      type="button"
      class="button primary"
      disabled={config.accounts.length === 0}
      onclick={() => { panel = { type: "add" }; }}
    >
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> Create combo
    </button>
  {/snippet}
</PageHeader>

<section class="workspace-section">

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
                      <GripVertical size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                    {/if}
                    <span class="priority">{index + 1}</span>
                    <span>
                      {accountLabels.get(target.accountId) ?? "Unknown account"}
                      <span class="meta-divider"></span>
                      <code>{target.upstreamModel}</code>
                    </span>
                  </li>
                {/each}
              </ol>
            {:else}
              <p>No upstream targets</p>
            {/if}
          </div>
          <span class={`badge ${combo.enabled ? "active" : ""}`}>
            {combo.enabled ? "Enabled" : "Disabled"}
          </span>
          <div class="row-actions">
            <button type="button" class="button" onclick={() => { panel = { type: "edit", combo }; }}>
              Edit
            </button>
            <button type="button" class="button quiet-danger" onclick={() => { deleteError = ""; panel = { type: "delete", combo }; }}>
              Delete
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">
      {config.accounts.length ? "Create a combo to give clients a stable model alias." : "Add a provider account to unlock model combos."}
    </p>
  {/if}
</section>

{#if panel?.type === "add"}
  <ComboModal
    {config}
    {testResults}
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
    title="Delete model combo?"
    description={`Clients will no longer be able to use ${target.id} as a model alias.`}
    {busy}
    error={deleteError}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>Cancel</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmDelete(target)}>
        {busy ? "Deleting…" : "Delete"}
      </button>
    </div>
  </Modal>
{/if}
