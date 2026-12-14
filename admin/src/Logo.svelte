<script lang="ts">
  let { collapsed = false }: { collapsed?: boolean } = $props();
  const wordId = $props.id();
</script>

<span class="brand" role="img" aria-labelledby={wordId}>
  <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <rect width="32" height="32" rx="8" fill="var(--mark)"/>
    <g transform="translate(4 4)" fill="none" stroke="var(--router)" stroke-width="2" stroke-linecap="round">
      <circle cx="5" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/>
      <path d="M7 12h4l6-5M11 12l6 5"/>
    </g>
  </svg>
  <span id={wordId} class="wordmark" class:visually-hidden={collapsed}>any<span>router</span></span>
</span>

<style>
  .brand { --mark:#0f3b33; --router:#19c3a3; display:inline-flex; align-items:center; gap:10px; white-space:nowrap; color:var(--ink); font:700 17px var(--font-ui); letter-spacing:-.01em; }
  :global([data-theme="light"]) .brand { --mark:#d7f3ec; --router:#0b8f78; }
  .wordmark span { color:var(--router); }
  svg { flex:none; }
  @container (width < 150px) { .wordmark { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden; } }
</style>
