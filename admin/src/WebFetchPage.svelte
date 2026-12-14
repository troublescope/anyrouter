<script lang="ts">
  import { Plus, Trash2 } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { addFirecrawlKey, clearFirecrawlKey, deleteFirecrawlKey } from "./api";
  import * as m from "./paraglide/messages.js";
  import Modal from "./Modal.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import OverflowMenu from "./OverflowMenu.svelte";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, header, onReload }: Props = $props();

  let open = $state(false);
  let removing = $state<{ id: string; label: string } | null>(null);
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
      error = m.webfetch_api_key_required();
      return;
    }
    const trimmedLabel = label.trim() || `Firecrawl #${firecrawlKeys.length + 1}`;
    busy = true;
    error = "";
    try {
      await addFirecrawlKey(trimmedLabel, trimmedKey);
      open = false;
      await onReload(m.webfetch_added_notice({ label: trimmedLabel }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.webfetch_save_failed();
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
      removing = null;
      await onReload(m.webfetch_removed_notice({ label: keyLabel }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.webfetch_remove_failed();
    } finally {
      busy = false;
    }
  }

  let clearOpen = $state(false);

  async function handleClearAll() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await clearFirecrawlKey();
      clearOpen = false;
      await onReload(m.webfetch_cleared_notice());
    } catch (err) {
      error = err instanceof Error ? err.message : m.webfetch_clear_failed();
    } finally {
      busy = false;
    }
  }
</script>

<PageBar
  title={m.webfetch_title()}
  description={m.webfetch_description()}
  {...header}
>
  {#snippet actions()}
    {#if firecrawlKeys.some((k) => k.source === "encrypted")}
      <OverflowMenu label={m.webfetch_clear_stored()} action={() => { error = ""; clearOpen = true; }} />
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
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> {m.webfetch_add_key()}
    </button>
  {/snippet}
</PageBar>

<section class="workspace-section">

  {#if firecrawlKeys.length > 0}
    <ul class="rows">
      {#each firecrawlKeys as item (item.id)}
        <li class="row">
          <div class="row-content">
            <h3>{item.label}</h3>
            <p class="mono">
              {item.masked}
              <span class="meta-divider"></span>
              {item.source === "encrypted" ? m.webfetch_source_encrypted() : m.webfetch_source_worker()}
            </p>
          </div>
          <span class="badge active">{m.webfetch_active()}</span>
          <div class="row-actions">
            {#if item.source === "encrypted"}
              <button
                type="button"
                class="button quiet-danger"
                disabled={busy}
                aria-label={m.webfetch_remove_aria({ label: item.label })}
                onclick={() => { error = ""; removing = item; }}
              >
                <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" /> {m.webfetch_remove()}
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
          <h3>{m.webfetch_configured_name()}</h3>
          <p>{m.webfetch_configured()}</p>
        </div>
        <span class="badge active">{m.webfetch_configured()}</span>
      </li>
    </ul>
  {:else}
    <p class="empty">{m.webfetch_empty({ fetchPath: "/v1/webfetch", search: "search=auto" })}</p>
  {/if}
</section>

{#if open}
  <Modal
    title={m.webfetch_add_title()}
    description={m.webfetch_add_description()}
    {busy}
    {error}
    onClose={() => { open = false; }}
  >
    <form class="editor" onsubmit={handleAdd}>
      <div class="field">
        <label for="fc-label">{m.webfetch_key_label()}</label>
        <input id="fc-label" type="text" bind:value={label} placeholder={m.webfetch_key_placeholder({ number: firecrawlKeys.length + 1 })} />
      </div>
      <div class="field">
        <label for="fc-key">{m.webfetch_api_key_label()}</label>
        <input id="fc-key" type="password" bind:value={apiKey} placeholder="fc-..." autocomplete="off" required />
      </div>
      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={() => { open = false; }}>{m.common_cancel()}</button>
        <button type="submit" class="button primary" disabled={busy}>{busy ? m.common_saving() : m.webfetch_add_key_button()}</button>
      </div>
    </form>
  </Modal>
{/if}

{#if clearOpen}
  <ConfirmDialog
    title={m.webfetch_clear_stored()}
    description={m.webfetch_clear_confirm_desc({ count: firecrawlKeys.filter(k => k.source === "encrypted").length })}
    {busy}
    {error}
    onClose={() => { clearOpen = false; }}
    onConfirm={handleClearAll} />
{:else if removing}
  {@const target = removing}
  <ConfirmDialog title={m.webfetch_remove()} description={m.webfetch_remove_aria({ label: target.label })}
    {busy} {error} onClose={() => { removing = null; }} onConfirm={() => handleRemoveOne(target.id, target.label)} />
{/if}
