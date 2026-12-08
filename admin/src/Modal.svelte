<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { X } from "lucide-svelte";

  interface Props {
    title: string;
    description: string;
    busy?: boolean;
    error?: string;
    onClose: () => void;
    children: Snippet;
  }

  let { title, description, busy = false, error = "", onClose, children }: Props = $props();
  let dialogEl: HTMLDialogElement | undefined = $state();

  onMount(() => {
    dialogEl?.showModal();
    return () => {
      if (dialogEl?.open) dialogEl.close();
    };
  });
</script>

<dialog
  bind:this={dialogEl}
  onclose={onClose}
  oncancel={(e) => { if (busy) e.preventDefault(); }}
>
  <div class="modal-heading">
    <h1>{title}</h1>
    <button
      type="button"
      class="button icon-button quiet"
      disabled={busy}
      aria-label="Close dialog"
      onclick={() => dialogEl?.close()}
    >
      <X size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
  </div>
  <p class="muted dialog-description">{description}</p>
  {#if error}
    <p class="form-error" role="alert">{error}</p>
  {/if}
  {@render children()}
</dialog>
