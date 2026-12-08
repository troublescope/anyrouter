<script lang="ts">
  import { Copy, Plus } from "lucide-svelte";
  import type { AdminConfig, CreatedRouterKey, RouterKey } from "../../src/admin/contracts";
  import { createKey, remove } from "./api";
  import Modal from "./Modal.svelte";

  interface Props {
    config: AdminConfig;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, onReload }: Props = $props();

  type Panel =
    | { type: "create" }
    | { type: "issued"; created: CreatedRouterKey }
    | { type: "revoke"; key: RouterKey };

  let panel = $state<Panel | null>(null);
  let label = $state("");
  let expiresInDays = $state("");
  let busy = $state(false);
  let error = $state("");
  let copiedSecret = $state(false);

  function keyStatus(k: RouterKey) {
    if (k.revokedAt !== null) return "Revoked";
    return k.expiresAt !== null && k.expiresAt * 1000 <= Date.now() ? "Expired" : "Active";
  }

  function formatDate(unixSec: number) {
    return new Date(unixSec * 1000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  async function handleCreate(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = label.trim();
    if (!trimmed) {
      error = "Key label is required.";
      return;
    }
    const daysRaw = expiresInDays.trim();
    const days = daysRaw ? Number(daysRaw) : undefined;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      error = "Expiration days must be between 1 and 3650.";
      return;
    }

    busy = true;
    error = "";
    try {
      const created = await createKey({
        label: trimmed,
        ...(days !== undefined ? { expiresInDays: days } : {}),
      });
      copiedSecret = false;
      panel = { type: "issued", created };
      await onReload("Router key created.");
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to create router key.";
    } finally {
      busy = false;
    }
  }

  async function confirmRevoke(k: RouterKey) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await remove("keys", k.id);
      panel = null;
      await onReload(`Revoked ${k.label}.`);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to revoke router key.";
    } finally {
      busy = false;
    }
  }
</script>

<section class="workspace-section">
  <div class="section-heading">
    <div>
      <h2>Router keys</h2>
      <p>Issue Bearer keys for clients calling <code>/v1</code></p>
    </div>
    <button
      type="button"
      class="button primary"
      onclick={() => {
        label = "";
        expiresInDays = "";
        error = "";
        panel = { type: "create" };
      }}
    >
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> Create key
    </button>
  </div>

  {#if config.keys.length > 0}
    <ul class="rows">
      {#each config.keys as k (k.id)}
        {@const status = keyStatus(k)}
        <li class="row">
          <div class="row-content">
            <h3>{k.label}</h3>
            <p class="mono">
              Created {formatDate(k.createdAt)}
              <span class="meta-divider"></span>
              {k.expiresAt ? `Expires ${formatDate(k.expiresAt)}` : "No expiration"}
            </p>
          </div>
          <span class={`badge ${status === "Active" ? "active" : "warn"}`}>{status}</span>
          <div class="row-actions">
            {#if status !== "Revoked"}
              <button
                type="button"
                class="button quiet-danger"
                onclick={() => { error = ""; panel = { type: "revoke", key: k }; }}
              >
                Revoke
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">Create a router key, then supply it as the Bearer API key in your client.</p>
  {/if}
</section>

{#if panel?.type === "create"}
  <Modal
    title="Create router key"
    description="This key can call every enabled model alias and discovered model through /v1."
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <form class="editor" onsubmit={handleCreate}>
      <div class="field">
        <label for="key-label">Key label</label>
        <input id="key-label" type="text" bind:value={label} placeholder="e.g. Cursor IDE" required />
      </div>
      <div class="field">
        <label for="key-exp">Expires in days (optional)</label>
        <input id="key-exp" type="number" min="1" max="3650" bind:value={expiresInDays} placeholder="Leave blank for no expiration" />
      </div>
      <div class="form-actions">
        <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>Cancel</button>
        <button type="submit" class="button primary" disabled={busy}>{busy ? "Creating…" : "Create key"}</button>
      </div>
    </form>
  </Modal>
{:else if panel?.type === "issued"}
  <Modal
    title="Save your router key"
    description="Copy this key now and store it somewhere safe. It will not be shown again."
    onClose={() => { panel = null; }}
  >
    <div class="editor">
      <div class="copy-row">
        <input type="text" readonly class="key-value" value={panel.created.secret} aria-label="Router API key" />
        <button
          type="button"
          class="button primary"
          onclick={() => {
            void navigator.clipboard?.writeText(panel!.type === "issued" ? panel!.created.secret : "").then(() => {
              copiedSecret = true;
            });
          }}
        >
          <Copy size={16} strokeWidth={1.5} aria-hidden="true" /> {copiedSecret ? "Copied" : "Copy"}
        </button>
      </div>
      <div class="form-actions">
        <button type="button" class="button" onclick={() => { panel = null; }}>Done</button>
      </div>
    </div>
  </Modal>
{:else if panel?.type === "revoke"}
  {@const target = panel.key}
  <Modal
    title="Revoke router key?"
    description={`Clients using ${target.label} will immediately lose access to the gateway.`}
    {busy}
    {error}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>Cancel</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmRevoke(target)}>
        {busy ? "Revoking…" : "Revoke key"}
      </button>
    </div>
  </Modal>
{/if}
