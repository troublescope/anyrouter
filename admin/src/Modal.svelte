<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { X } from "lucide-svelte";
  import * as m from "./paraglide/messages.js";

  interface Props {
    title: string;
    description: string;
    busy?: boolean;
    persistent?: boolean;
    error?: string;
    onClose: () => void;
    children: Snippet;
  }

  let { title, description, busy = false, persistent = false, error = "", onClose, children }: Props = $props();
  let dialogEl: HTMLDialogElement | undefined = $state();
  let unmounting = false;
  const lockClose = $derived(busy || persistent);
  const headingId = $props.id();

  onMount(() => {
    dialogEl?.showModal();
    return () => {
      unmounting = true;
      if (dialogEl?.open) dialogEl.close();
    };
  });
  const supportsClosedBy = typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype;

  function handleBackdropClick(event: MouseEvent) {
    if (lockClose || supportsClosedBy || !dialogEl || event.target !== dialogEl) return;
    const rect = dialogEl.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) dialogEl.close();
  }
</script>

<dialog
  bind:this={dialogEl}
  aria-labelledby={headingId}
  aria-describedby={`${headingId}-description`}
  closedby={lockClose ? "none" : "any"}
  onclick={handleBackdropClick}
  onclose={() => { if (!unmounting) onClose(); }}
  oncancel={(e) => { if (lockClose) e.preventDefault(); }}
>
  <div class="modal-heading">
    <h1 id={headingId}>{title}</h1>
    {#if !persistent}
      <button
        type="button"
        class="button icon-button quiet"
        disabled={busy}
        aria-label={m.common_close_dialog()}
        onclick={() => dialogEl?.close()}
      >
        <X size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
    {/if}
  </div>
  <p class="muted dialog-description" id={`${headingId}-description`}>{description}</p>
  {#if error}
    <p class="form-error" role="alert">{error}</p>
  {/if}
  {@render children()}
</dialog>
