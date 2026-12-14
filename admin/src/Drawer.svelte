<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { X } from "lucide-svelte";
  import * as m from "./paraglide/messages.js";
  let { children, onClose }: { children: Snippet; onClose: () => void } = $props();
  let drawer: HTMLDialogElement;
  onMount(() => {
    drawer.showModal();
    const desktop = matchMedia("(min-width: 768px)");
    desktop.addEventListener("change", onClose);
    return () => { desktop.removeEventListener("change", onClose); drawer.close(); };
  });
</script>
<dialog class="drawer" bind:this={drawer} aria-label={m.common_nav_label()} onclose={onClose}
  onclick={(e) => { if (e.target === drawer && e.clientX > drawer.getBoundingClientRect().right) drawer.close(); }}>
  <button type="button" class="button quiet icon-button" aria-label={m.common_close_dialog()} onclick={() => drawer.close()}><X size={18}/></button>
  {@render children()}
</dialog>
