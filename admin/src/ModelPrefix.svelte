<script lang="ts">
  import * as m from "./paraglide/messages.js";
  let { value = $bindable(), fallback, model = "model" }: { value: string; fallback: string; model?: string } = $props();
  const id = $props.id();
</script>

<div class="field">
  <label for={id}>{m.custom_prefix()}</label>
  <input {id} name="prefix" bind:value maxlength="32" placeholder={fallback} pattern="[a-zA-Z][a-zA-Z0-9_\-]*"
    autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="{id}-hint" />
  <span class="hint" id="{id}-hint">{m.custom_prefix_example({ id: `${value.trim().toLowerCase() || fallback}/${model}` })}</span>
</div>
