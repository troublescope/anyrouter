<script lang="ts">
  import { Copy, Plus } from "lucide-svelte";
  import type { AdminConfig, CreatedRouterKey, RouterKey } from "../../src/admin/contracts";
  import { createKey, remove } from "./api";
  import { copyText } from "./clipboard";
  import Modal from "./Modal.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, header, onReload }: Props = $props();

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
  let keyInputEl: HTMLInputElement | undefined = $state();

  async function copyIssuedSecret(secret: string) {
    if (await copyText(secret, keyInputEl)) copiedSecret = true;
  }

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

<PageHeader
  title="Router keys"
  description="Issue and revoke Bearer keys for /v1 clients"
  {...header}
>
  {#snippet actions()}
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
  {@const issued = panel.created}
  <Modal
    title="Save your router key"
    description="Copy this key now. You won't be able to see it again."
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
          aria-label="Router API key"
          onfocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          class="button primary"
          onclick={() => void copyIssuedSecret(issued.secret)}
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
