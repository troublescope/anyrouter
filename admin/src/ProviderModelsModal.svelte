<script lang="ts">
  import { onMount } from "svelte";
  import { RefreshCw } from "lucide-svelte";
  import type { ProviderAccount } from "../../src/admin/contracts";
  import { fetchAccountModels, saveAccountModels, type ProviderModelSelection } from "./api";
  import Modal from "./Modal.svelte";

  interface Props {
    account: ProviderAccount;
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { account, onClose, onSaved }: Props = $props();

  let models = $state<ProviderModelSelection[]>([]);
  let initialEnabled = new Map<string, boolean>();
  let loading = $state(true);
  let refreshing = $state(false);
  let busy = $state(false);
  let error = $state("");
  let filter = $state("");
  let customModelId = $state("");

  async function loadModels(forceRefresh = false) {
    if (forceRefresh) refreshing = true;
    else loading = true;
    error = "";
    try {
      const res = await fetchAccountModels(account.id, undefined, { refresh: forceRefresh });
      models = res.models;
      initialEnabled = new Map(res.models.map((m) => [m.id, m.enabled]));
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to load provider models.";
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  onMount(() => {
    void loadModels(false);
  });

  let filtered = $derived(
    models.filter((m) => !filter.trim() || m.id.toLowerCase().includes(filter.trim().toLowerCase())),
  );

  function addCustomModel() {
    const id = customModelId.trim();
    if (!id) return;
    if (!models.some((m) => m.id === id)) {
      models = [{ id, enabled: true, custom: true }, ...models];
    }
    customModelId = "";
  }

  function setAll(value: boolean) {
    const visibleIds = new Set(filtered.map((m) => m.id));
    models = models.map((m) => (visibleIds.has(m.id) ? { ...m, enabled: value } : m));
  }

  async function handleSave(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const enable: string[] = [];
    const disable: string[] = [];
    for (const m of models) {
      const prev = initialEnabled.get(m.id);
      if (m.enabled && prev !== true) enable.push(m.id);
      else if (!m.enabled && prev !== false) disable.push(m.id);
    }
    if (enable.length === 0 && disable.length === 0) {
      onClose();
      return;
    }
    busy = true;
    error = "";
    try {
      await saveAccountModels(account.id, { enable, disable });
      onSaved(`Model selection saved for ${account.label}.`);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to save model selection.";
    } finally {
      busy = false;
    }
  }
</script>

<Modal
  title="Active models"
  description={`Choose which ${account.label} models are listed and routable.`}
  {busy}
  {error}
  {onClose}
>
  {#if loading}
    <p class="muted">Loading provider catalog…</p>
  {:else}
    <form class="editor" onsubmit={handleSave}>
      <div class="choice-row">
        <input
          type="search"
          class="model-search"
          style="flex: 1;"
          bind:value={filter}
          placeholder="Filter models"
          aria-label="Filter provider models"
        />
        <button type="button" class="button quiet" disabled={refreshing} onclick={() => void loadModels(true)}>
          <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
        <button type="button" class="button quiet" onclick={() => setAll(true)}>Enable visible</button>
        <button type="button" class="button quiet" onclick={() => setAll(false)}>Disable visible</button>
      </div>

      <div class="copy-row">
        <input
          type="text"
          class="key-value model-search"
          bind:value={customModelId}
          placeholder="Add custom model ID (e.g. gpt-4.1)"
          onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); addCustomModel(); } }}
        />
        <button type="button" class="button" onclick={addCustomModel}>Add</button>
      </div>

      <div class="model-pick-list">
        {#if filtered.length === 0}
          <p class="muted" style="padding: 8px 0;">No models match your filter.</p>
        {:else}
          {#each filtered as model (model.id)}
            <div class="choice">
              <input id={`m-${model.id}`} type="checkbox" bind:checked={model.enabled} />
              <label for={`m-${model.id}`}>
                <code>{model.id}</code>
                {#if model.custom}
                  <span class="badge" style="margin-inline-start: 8px;">Custom</span>
                {/if}
              </label>
            </div>
          {/each}
        {/if}
      </div>

      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={onClose}>Cancel</button>
        <button type="submit" class="button primary" disabled={busy}>
          {busy ? "Saving…" : "Save selection"}
        </button>
      </div>
    </form>
  {/if}
</Modal>
