<script lang="ts">
  import type { AdminConfig } from "../../src/admin/contracts";
  import { clearFirecrawlKey, saveFirecrawlKey } from "./api";
  import Modal from "./Modal.svelte";

  interface Props {
    config: AdminConfig;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, onReload }: Props = $props();

  let open = $state(false);
  let apiKey = $state("");
  let busy = $state(false);
  let error = $state("");

  async function handleSave(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = apiKey.trim();
    if (!trimmed) {
      error = "Firecrawl API key is required.";
      return;
    }
    busy = true;
    error = "";
    try {
      await saveFirecrawlKey(trimmed);
      open = false;
      await onReload("Firecrawl API key saved.");
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to save Firecrawl key.";
    } finally {
      busy = false;
    }
  }

  async function handleClear() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await clearFirecrawlKey();
      open = false;
      await onReload("Firecrawl API key removed.");
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to remove Firecrawl key.";
    } finally {
      busy = false;
    }
  }
</script>

<section class="workspace-section">
  <div class="section-heading">
    <div>
      <h2>WebFetch &amp; Search</h2>
      <p>Scrape and search public web pages via Firecrawl (<code>/v1/webfetch</code> and <code>search=auto</code>)</p>
    </div>
    <button
      type="button"
      class="button primary"
      onclick={() => { apiKey = ""; error = ""; open = true; }}
    >
      {config.firecrawlConfigured ? "Update key" : "Configure key"}
    </button>
  </div>

  <ul class="rows">
    <li class="row">
      <div class="row-content">
        <h3>Firecrawl API</h3>
        <p>
          {config.firecrawlConfigured
            ? "Encrypted key stored in D1 (or Worker secret)."
            : "Add a Firecrawl API key to enable web_fetch and web_search."}
        </p>
      </div>
      <span class={`badge ${config.firecrawlConfigured ? "active" : ""}`}>
        {config.firecrawlConfigured ? "Configured" : "Not configured"}
      </span>
      <div class="row-actions">
        <button type="button" class="button" onclick={() => { apiKey = ""; error = ""; open = true; }}>
          {config.firecrawlConfigured ? "Edit" : "Set key"}
        </button>
      </div>
    </li>
  </ul>
</section>

{#if open}
  <Modal
    title="Configure Firecrawl"
    description="Set your Firecrawl API key to enable /v1/webfetch and search=auto."
    {busy}
    {error}
    onClose={() => { open = false; }}
  >
    <form class="editor" onsubmit={handleSave}>
      <div class="field">
        <label for="fc-key">Firecrawl API key</label>
        <input id="fc-key" type="password" bind:value={apiKey} placeholder="fc-..." autocomplete="off" />
      </div>
      <div class="form-actions">
        {#if config.firecrawlConfigured}
          <button type="button" class="button quiet-danger" disabled={busy} onclick={() => void handleClear()}>
            Remove key
          </button>
        {/if}
        <button type="button" class="button quiet" disabled={busy} onclick={() => { open = false; }}>Cancel</button>
        <button type="submit" class="button primary" disabled={busy}>{busy ? "Saving…" : "Save key"}</button>
      </div>
    </form>
  </Modal>
{/if}
