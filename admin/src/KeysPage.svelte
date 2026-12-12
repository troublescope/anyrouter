<script lang="ts">
  import { Copy, Plus } from "lucide-svelte";
  import type { AdminConfig, CreatedRouterKey, RouterKey } from "../../src/admin/contracts";
  import { clearRevokedKeys, createKey, deleteKeyPermanently, remove, updateKeyScope } from "./api";
  import { copyText } from "./clipboard";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import { formatDate } from "./locale";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, header, onReload }: Props = $props();

  type Panel =
    | { type: "create" }
    | { type: "issued"; created: CreatedRouterKey }
    | { type: "revoke"; key: RouterKey }
    | { type: "delete"; key: RouterKey }
    | { type: "clearRevoked" }
    | { type: "scope"; key: RouterKey };

  let panel = $state<Panel | null>(null);
  let label = $state("");
  let expiresInDays = $state("");
  let scopeFilter = $state("");
  let selectedScope = $state<string[]>([]);
  const availableScopeModels = $derived.by(() => {
    const all = [...new Set([...config.combos.map((c) => c.id), ...config.discoveredModels])];
    const q = scopeFilter.trim().toLowerCase();
    return (q ? all.filter((id) => id.toLowerCase().includes(q)) : all).slice(0, 80);
  });

  function toggleScope(id: string) {
    selectedScope = selectedScope.includes(id)
      ? selectedScope.filter((s) => s !== id)
      : [...selectedScope, id];
  }

  function openScopeEditor(key: RouterKey) {
    selectedScope = [...(key.allowedModels ?? [])];
    scopeFilter = "";
    error = "";
    panel = { type: "scope", key };
  }

  async function saveScope(key: RouterKey) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await updateKeyScope(key.id, { allowedModels: selectedScope.length ? [...selectedScope] : null });
      panel = null;
      await onReload(m.keys_scope_saved_notice({ label: key.label }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.keys_create_failed();
    } finally {
      busy = false;
    }
  }
  let busy = $state(false);
  let error = $state("");
  let copiedSecret = $state(false);
  let keyInputEl: HTMLInputElement | undefined = $state();

  async function copyIssuedSecret(secret: string) {
    if (await copyText(secret, keyInputEl)) copiedSecret = true;
  }

  function keyStatus(k: RouterKey): string {
    if (k.revokedAt !== null) return m.keys_status_revoked();
    return k.expiresAt !== null && k.expiresAt * 1000 <= Date.now() ? m.keys_status_expired() : m.keys_status_active();
  }

  function isRevoked(k: RouterKey): boolean {
    return k.revokedAt !== null;
  }

  async function handleCreate(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = label.trim();
    if (!trimmed) {
      error = m.keys_label_required();
      return;
    }
    const daysRaw = expiresInDays.trim();
    const days = daysRaw ? Number(daysRaw) : undefined;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      error = m.keys_exp_invalid();
      return;
    }

    const allowedModels = [...selectedScope];
    if (allowedModels.length > 256) {
      error = m.keys_create_failed();
      return;
    }

    busy = true;
    error = "";
    try {
      const created = await createKey({
        label: trimmed,
        ...(days !== undefined ? { expiresInDays: days } : {}),
        ...(allowedModels.length ? { allowedModels } : {}),
      });
      copiedSecret = false;
      panel = { type: "issued", created };
      await onReload(m.keys_created_notice());
    } catch (err) {
      error = err instanceof Error ? err.message : m.keys_create_failed();
    } finally {
      busy = false;
    }
  }

  const revokedCount = $derived(config.keys.filter((k) => k.revokedAt !== null).length);

  async function confirmRevoke(k: RouterKey) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await remove("keys", k.id);
      panel = null;
      await onReload(m.keys_revoked_notice({ label: k.label }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.keys_revoke_failed();
    } finally {
      busy = false;
    }
  }

  async function confirmDelete(k: RouterKey) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await deleteKeyPermanently(k.id);
      panel = null;
      await onReload(m.keys_deleted_notice({ label: k.label }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.keys_delete_failed();
    } finally {
      busy = false;
    }
  }

  async function confirmClearRevoked() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      const { deleted } = await clearRevokedKeys();
      panel = null;
      await onReload(m.keys_cleared_revoked_notice({ count: deleted }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.keys_clear_revoked_failed();
    } finally {
      busy = false;
    }
  }
</script>

<PageHeader
  title={m.keys_title()}
  description={m.keys_description()}
  {...header}
>
  {#snippet actions()}
    {#if revokedCount > 0}
      <button
        type="button"
        class="button quiet-danger"
        onclick={() => { error = ""; panel = { type: "clearRevoked" }; }}
      >
        {m.keys_clear_revoked({ count: revokedCount })}
      </button>
    {/if}
    <button
      type="button"
      class="button primary"
      onclick={() => {
        label = "";
        expiresInDays = "";
        selectedScope = [];
        scopeFilter = "";
        error = "";
        panel = { type: "create" };
      }}
    >
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> {m.keys_create()}
    </button>
  {/snippet}
</PageHeader>

<section class="workspace-section">

  {#if config.keys.length > 0}
    <ul class="rows">
      {#each config.keys as k (k.id)}
        {@const status = keyStatus(k)}
        <li class="row">
          <div class="row-content">
            <h3>{k.label}</h3>
            <p class="mono">
              {m.keys_created_on({ date: formatDate(k.createdAt) })}
              <span class="meta-divider"></span>
              {k.expiresAt ? m.keys_expires_on({ date: formatDate(k.expiresAt) }) : m.keys_no_expiration()}
            </p>
            {#if k.allowedModels}
              <p class="mono">{m.keys_scope_restricted({ count: k.allowedModels.length, models: k.allowedModels.join(", ") })}</p>
            {/if}
          </div>
          <span class={`badge ${!isRevoked(k) && status === m.keys_status_active() ? "active" : "warn"}`}>{status}</span>
          <div class="row-actions">
            {#if !isRevoked(k)}
              <button
                type="button"
                class="button"
                onclick={() => openScopeEditor(k)}
              >
                {m.keys_scope_edit()}
              </button>
              <button
                type="button"
                class="button quiet-danger"
                onclick={() => { error = ""; panel = { type: "revoke", key: k }; }}
              >
                {m.keys_revoke()}
              </button>
            {:else}
              <button
                type="button"
                class="button quiet-danger"
                onclick={() => { error = ""; panel = { type: "delete", key: k }; }}
              >
                {m.keys_delete()}
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">{m.keys_empty()}</p>
  {/if}
</section>

{#snippet scopePicker(prefix: string)}
  <div class="field">
    <span class="field-label">{m.keys_scope_label()}</span>
    {#if selectedScope.length}
      <div>
        {#each selectedScope as id (id)}
          <span class="badge mono">{id} <button type="button" class="button quiet" onclick={() => toggleScope(id)} aria-label={m.keys_scope_edit()}>×</button></span>
        {/each}
      </div>
    {/if}
    <input
      type="search"
      bind:value={scopeFilter}
      placeholder={m.keys_scope_filter_placeholder()}
      aria-label={m.keys_scope_filter_placeholder()}
    />
    <div style="max-height:180px;overflow:auto">
      {#each availableScopeModels as id (id)}
        <div class="choice">
          <input id="{prefix}-{id}" type="checkbox" checked={selectedScope.includes(id)} onchange={() => toggleScope(id)} />
          <label for="{prefix}-{id}" class="mono">{id}</label>
        </div>
      {/each}
    </div>
    {#if !selectedScope.length}
      <span class="hint">{m.keys_scope_empty_hint()}</span>
    {/if}
  </div>
{/snippet}

{#if panel?.type === "create"}
  <Modal
    title={m.keys_create_title()}
    description={m.keys_create_description()}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <form class="editor" onsubmit={handleCreate}>
      <div class="field">
        <label for="key-label">{m.keys_label()}</label>
        <input id="key-label" type="text" bind:value={label} placeholder={m.keys_label_placeholder()} required />
      </div>
      {scopePicker("create")}
      <div class="field">
        <label for="key-exp">{m.keys_exp_label()}</label>
        <input id="key-exp" type="number" min="1" max="3650" bind:value={expiresInDays} placeholder={m.keys_exp_placeholder()} />
      </div>
      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
        <button type="submit" class="button primary" disabled={busy}>{busy ? m.keys_creating() : m.keys_create()}</button>
      </div>
    </form>
  </Modal>
{:else if panel?.type === "issued"}
  {@const issued = panel.created}
  <Modal
    title={m.keys_issue_title()}
    description={m.keys_issue_description()}
    persistent={true}
    onClose={() => {}}
  >
    <div class="editor">
      <div class="copy-row">
        <input
          bind:this={keyInputEl}
          type="text"
          readonly
          class="key-value"
          value={issued.secret}
          aria-label={m.keys_issue_aria()}
          onfocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          class="button primary"
          onclick={() => void copyIssuedSecret(issued.secret)}
        >
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedSecret ? m.common_copied() : m.common_copy()}
        </button>
      </div>
      <div class="form-actions">
        <button type="button" class="button" onclick={() => { panel = null; }}>{m.keys_done()}</button>
      </div>
    </div>
  </Modal>
{:else if panel?.type === "revoke"}
  {@const target = panel.key}
  <Modal
    title={m.keys_revoke_title()}
    description={m.keys_revoke_description({ label: target.label })}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmRevoke(target)}>
        {busy ? m.keys_revoking() : m.keys_revoke_key()}
      </button>
    </div>
  </Modal>
{:else if panel?.type === "delete"}
  {@const target = panel.key}
  <Modal
    title={m.keys_delete_title()}
    description={m.keys_delete_description({ label: target.label })}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmDelete(target)}>
        {busy ? m.keys_deleting() : m.keys_delete_key()}
      </button>
    </div>
  </Modal>
{:else if panel?.type === "clearRevoked"}
  <Modal
    title={m.keys_clear_revoked_title()}
    description={m.keys_clear_revoked_description({ count: revokedCount })}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmClearRevoked()}>
        {busy ? m.keys_clearing_revoked() : m.keys_clear_revoked_confirm()}
      </button>
    </div>
  </Modal>
{:else if panel?.type === "scope"}
  {@const target = panel.key}
  <Modal
    title={m.keys_scope_edit()}
    description={target.label}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <form class="editor" onsubmit={(event) => { event.preventDefault(); void saveScope(target); }}>
      {scopePicker("scope-edit")}
      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
        <button type="submit" class="button primary" disabled={busy}>{m.keys_scope_save()}</button>
      </div>
    </form>
  </Modal>
{/if}
