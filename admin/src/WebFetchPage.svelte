<script lang="ts">
  import { Plus, Trash2 } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { addFirecrawlKey, clearFirecrawlKey, deleteFirecrawlKey } from "./api";
  import Modal from "./Modal.svelte";

  interface Props {
    config: AdminConfig;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, onReload }: Props = $props();

  let open = $state(false);
  let label = $state("");
  let apiKey = $state("");
  let busy = $state(false);
  let error = $state("");

  let firecrawlKeys = $derived(config.firecrawlKeys ?? []);

  async function handleAdd(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      error = "Firecrawl API key is required.";
      return;
    }
    const trimmedLabel = label.trim() || `Firecrawl #${firecrawlKeys.length + 1}`;
    busy = true;
    error = "";
    try {
      await addFirecrawlKey(trimmedLabel, trimmedKey);
      open = false;
      await onReload(`Added Firecrawl key "${trimmedLabel}".`);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to save Firecrawl key.";
    } finally {
      busy = false;
    }
  }

  async function handleRemoveOne(id: string, keyLabel: string) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await deleteFirecrawlKey(id);
      await onReload(`Removed Firecrawl key "${keyLabel}".`);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to remove Firecrawl key.";
    } finally {
      busy = false;
    }
  }

  async function handleClearAll() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await clearFirecrawlKey();
      await onReload("Removed all stored Firecrawl API keys.");
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to remove Firecrawl keys.";
    } finally {
      busy = false;
    }
  }
</script>

<section class="workspace-section">
  <div class="section-heading">
    <div>
      <h2>WebFetch &amp; Search</h2>
      <p>
        Scrape and search public web pages via Firecrawl (<code>/v1/webfetch</code> and <code>search=auto</code>).
        Multiple keys automatically rotate and fail over on rate limits or errors.
      </p>
    </div>
    <div style="display: flex; gap: 8px; flex-wrap: wrap;">
      {#if firecrawlKeys.some((k) => k.source === "encrypted")}
        <button type="button" class="button quiet-danger" disabled={busy} onclick={() => void handleClearAll()}>
          Clear stored keys
        </button>
      {/if}
      <button
        type="button"
        class="button primary"
        onclick={() => {
          label = "";
          apiKey = "";
          error = "";
          open = true;
        }}
      >
        <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> Add Firecrawl key
      </button>
    </div>
  </div>

  {#if firecrawlKeys.length > 0}
    <ul class="rows">
      {#each firecrawlKeys as item (item.id)}
        <li class="row">
          <div class="row-content">
            <h3>{item.label}</h3>
            <p class="mono">
              {item.masked}
              <span class="meta-divider"></span>
              {item.source === "encrypted" ? "Encrypted in D1" : "Worker secret"}
            </p>
          </div>
          <span class="badge active">Active</span>
          <div class="row-actions">
            {#if item.source === "encrypted"}
              <button
                type="button"
                class="button quiet-danger"
                disabled={busy}
                aria-label={`Remove ${item.label}`}
                onclick={() => void handleRemoveOne(item.id, item.label)}
              >
                <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" /> Remove
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else if config.firecrawlConfigured}
    <ul class="rows">
      <li class="row">
        <div class="row-content">
          <h3>Firecrawl API</h3>
          <p>Configured</p>
        </div>
        <span class="badge active">Configured</span>
      </li>
    </ul>
  {:else}
    <p class="empty">Add one or more Firecrawl API keys to enable <code>/v1/webfetch</code> and <code>search=auto</code>.</p>
  {/if}
</section>

{#if open}
  <Modal
    title="Add Firecrawl key"
    description="Add a Firecrawl API key for /v1/webfetch and search=auto. Multiple keys automatically fail over on 429 or errors."
    {busy}
    {error}
    onClose={() => { open = false; }}
  >
    <form class="editor" onsubmit={handleAdd}>
      <div class="field">
        <label for="fc-label">Key label</label>
        <input id="fc-label" type="text" bind:value={label} placeholder={`e.g. Firecrawl #${firecrawlKeys.length + 1}`} />
      </div>
      <div class="field">
        <label for="fc-key">Firecrawl API key</label>
        <input id="fc-key" type="password" bind:value={apiKey} placeholder="fc-..." autocomplete="off" required />
      </div>
      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={() => { open = false; }}>Cancel</button>
        <button type="submit" class="button primary" disabled={busy}>{busy ? "Saving…" : "Add key"}</button>
      </div>
    </form>
  </Modal>
{/if}
