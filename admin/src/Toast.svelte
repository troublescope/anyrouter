<script lang="ts">
  let { message }: { message: string } = $props();
</script>
<p class="notice visible-notice" role="status">{message}</p>
