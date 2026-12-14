<script lang="ts">
  import Modal from "./Modal.svelte";
  import * as m from "./paraglide/messages.js";
  let { title, description, busy, error, onClose, onConfirm }: {
    title: string; description: string; busy: boolean; error: string; onClose: () => void; onConfirm: () => void;
  } = $props();
</script>
<Modal {title} {description} {busy} {error} {onClose}>
  <div class="form-actions">
    <button type="button" class="button quiet" disabled={busy} onclick={onClose}>{m.common_cancel()}</button>
    <button type="button" class="button danger" disabled={busy} onclick={onConfirm}>{busy ? m.common_saving() : title}</button>
  </div>
</Modal>
