<script lang="ts">
  import * as m from "./paraglide/messages.js";

  interface Props {
    prefix: string;
    models: string[];
    selectedScope: string[];
    scopeFilter: string;
    onToggle: (id: string) => void;
  }

  let { prefix, models, selectedScope, scopeFilter = $bindable(""), onToggle }: Props = $props();
</script>

<div class="field">
  <span class="field-label">{m.keys_scope_label()}</span>
  {#if selectedScope.length}
    <div>
      {#each selectedScope as id (id)}
        <span class="badge mono">{id} <button type="button" class="button quiet" onclick={() => onToggle(id)} aria-label={m.keys_scope_edit()}>×</button></span>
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
    {#each models as id (id)}
      <div class="choice">
        <input id="{prefix}-{id}" type="checkbox" checked={selectedScope.includes(id)} onchange={() => onToggle(id)} />
        <label for="{prefix}-{id}" class="mono">{id}</label>
      </div>
    {/each}
  </div>
  {#if !selectedScope.length}
    <span class="hint">{m.keys_scope_empty_hint()}</span>
  {/if}
</div>
