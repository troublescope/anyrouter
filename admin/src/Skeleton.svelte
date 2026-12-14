<script lang="ts">
  let { count = 4 }: { count?: number } = $props();
</script>
<div class="skeleton-row" aria-hidden="true">
  {#each Array(count) as _, i (i)}<span class="skeleton skeleton-card"></span>{/each}
</div>
