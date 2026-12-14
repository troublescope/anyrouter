<script lang="ts">
  import { Copy, Check } from "lucide-svelte";
  import { copyText } from "./clipboard";
  import * as m from "./paraglide/messages.js";
  let { text, label }: { text: string; label: string } = $props();
  let result = $state<boolean | null>(null);
  $effect(() => {
    if (result === null) return;
    const timer = setTimeout(() => result = null, 2000);
    return () => clearTimeout(timer);
  });
</script>
<button type="button" onclick={async () => { result = await copyText(text); }}>
  <span>{label}</span><code>{text}</code>
  <span aria-live="polite">{#if result}<Check size={16}/>{m.common_copied()}{:else}<Copy size={16}/>{result === false ? m.copy_failed() : m.common_copy()}{/if}</span>
</button>
<style>
  button { width: 100%; text-align: start; padding: 10px 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; background: var(--paper); border: 1px solid var(--line); color: var(--ink); border-radius: var(--radius-md); font-size: 13px; cursor: pointer; }
  button:hover { border-color: var(--accent-text); }
  code { flex: 1 1 160px; font-size: 12px; overflow-wrap: anywhere; }
  @media (width < 600px) {
    button { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; }
    span:last-child { grid-column: 2; grid-row: 1/3; }
  }
  span:last-child { display: flex; align-items: center; gap: 6px; margin-left: auto; color: var(--accent-text); }
</style>
