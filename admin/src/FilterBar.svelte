<script lang="ts">
  import * as m from "./paraglide/messages.js";
  let { model = $bindable(""), errors = $bindable(false) } = $props();
</script>
<div class="filters">
  <input class="model-search" type="search" aria-label={m.models_filter_aria()} placeholder={m.models_filter_placeholder()} bind:value={model}/>
  <button class="preset-btn" class:active={!errors} aria-pressed={!errors} onclick={() => errors = false}>{m.overview_log_filter_all()}</button>
  <button class="preset-btn" class:active={errors} aria-pressed={errors} onclick={() => errors = true}>{m.overview_log_filter_errors()}</button>
</div>
<style>
  .filters { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  input { flex: 1 1 128px; }
</style>
