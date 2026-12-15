<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { Ellipsis, LogOut, Moon, Sun, X } from "lucide-svelte";
  import Logo from "./Logo.svelte";
  import * as m from "./paraglide/messages.js";
  let { navigation, theme, locale, toggleTheme, setLocale, trigger, onAction, onClose }: {
    navigation: Snippet<[() => void]>; theme: "dark" | "light"; locale: "en" | "id";
    toggleTheme: () => void; setLocale: (value: "en" | "id") => void;
    trigger: HTMLButtonElement; onAction: (action: "cache" | "logout") => void; onClose: () => void;
  } = $props();
  let drawer: HTMLDialogElement;
  let closeButton: HTMLButtonElement;
  let more: HTMLButtonElement;
  let overflow = $state(false);
  let closing = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  let start: PointerEvent | undefined;

  function close() {
    if (closing) return;
    closing = true;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) drawer.close();
    else timer = setTimeout(() => drawer.close(), 200);
  }

  function swipe(event: PointerEvent) {
    if (start?.pointerId !== event.pointerId) return;
    const dx = start.clientX - event.clientX;
    if (dx > 56 && dx > Math.abs(start.clientY - event.clientY) * 1.5) close();
    start = undefined;
  }

  function keyboard(event: KeyboardEvent) {
    if (event.key === "Escape" && overflow) {
      event.preventDefault();
      overflow = false;
      more.focus();
    }
    if (event.key !== "Tab") return;
    const last = drawer.querySelectorAll("button");
    const end = last[last.length-1]!;
    if (event.shiftKey && event.target === closeButton || !event.shiftKey && event.target === end) {
      event.preventDefault();
      (event.shiftKey ? end : closeButton).focus();
    }
  }

  onMount(() => {
    drawer.showModal();
    closeButton.focus();
    const desktop = matchMedia("(min-width: 768px)");
    const resize = () => drawer.close();
    desktop.addEventListener("change", resize);
    return () => {
      clearTimeout(timer);
      desktop.removeEventListener("change", resize);
      drawer.close();
      trigger.focus({preventScroll:true});
    };
  });
</script>
<dialog class="drawer" class:closing bind:this={drawer} aria-modal="true" aria-label={m.common_nav_label()} onclose={onClose}
  oncancel={e => { e.preventDefault(); close(); }} onkeydown={keyboard}
  onpointerdown={e => { start = e; }} onpointerup={swipe} onpointercancel={() => start = undefined}
  onclickcapture={e => {
    if (closing) { e.stopPropagation(); return; }
    if (e.target === drawer && e.clientX >= drawer.getBoundingClientRect().right) close();
    if (!(e.target as Element).closest('.overflow')) overflow = false;
  }}>
  <header>
    <Logo/><span class="brand-tag">v1</span>
    <button bind:this={closeButton} aria-label={m.menu_close()} onclick={close}><X size={20}/></button>
  </header>
  {@render navigation(close)}
  <footer>
    <div class="tools">
      <div class="languages" role="group" aria-label={m.language_label()}>
        {#each ["en","id"] as const as code}
          <button aria-pressed={locale === code} onclick={() => setLocale(code)}>{code.toUpperCase()}</button>
        {/each}
      </div>
      <button aria-label={theme === "dark" ? m.common_theme_to_light() : m.common_theme_to_dark()} onclick={toggleTheme}>
        {#if theme === "dark"}<Sun size={20}/>{:else}<Moon size={20}/>{/if}
      </button>
    </div>
    <small>{m.common_basic_auth()} · /v1</small>
    <div class="actions">
      <button class="logout" onclick={() => onAction("logout")}><LogOut size={18}/>{m.common_logout()}</button>
      <div class="overflow">
        <button bind:this={more} aria-label={m.more_actions()} aria-expanded={overflow} onclick={() => overflow = !overflow}><Ellipsis size={20}/></button>
        {#if overflow}<button class="cache" onclick={() => { overflow = false; more.focus(); onAction("cache"); }}>{m.cache_clear()}</button>{/if}
      </div>
    </div>
  </footer>
</dialog>

<style>
  .drawer[open] {
    display:grid; grid-template-rows:56px minmax(0,1fr) auto; margin:0; inset:0 auto 0 0;
    inline-size:min(84vw,320px); max-inline-size:none; block-size:100dvh; max-block-size:none;
    padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom) env(safe-area-inset-left);
    border:0; border-radius:0 16px 16px 0; overflow:hidden; touch-action:pan-y pinch-zoom;
  }
  .drawer::backdrop { background:rgba(0,0,0,.55); }
  @media (prefers-reduced-motion:no-preference) {
    .drawer[open] { animation:slide-in 200ms ease-out; }
    .drawer[open]::backdrop { animation:fade-in 150ms ease-out; }
    .drawer[open].closing { animation:slide-out 200ms ease-out forwards; }
    .drawer[open].closing::backdrop { animation:fade-out 150ms ease-out forwards; }
  }
  @keyframes slide-in { from { transform:translateX(-100%); } }
  @keyframes slide-out { to { transform:translateX(-100%); } }
  @keyframes fade-in { from { opacity:0; } }
  @keyframes fade-out { to { opacity:0; } }
  header,.tools,.actions { display:flex; align-items:center; gap:8px; }
  header { padding-inline:16px 12px; }
  header button { margin-inline-start:auto; }
  button { display:flex; align-items:center; justify-content:center; padding:0; min-inline-size:44px; min-block-size:44px; border:0; border-radius:10px; background:transparent; cursor:pointer; color:var(--secondary); font:500 14px var(--font-ui); }
  button:is(:hover,:active) { background:var(--surface-raised); color:var(--ink); }
  header button { background-clip:content-box; padding:2px; box-sizing:border-box; }
  .drawer :global(nav) { order:0; overflow-y:auto; overscroll-behavior:contain; padding-inline:12px; box-sizing:border-box; }
  .drawer :global(.nav-section) { margin-block-start:16px; }
  .drawer :global(.nav-section-label) { font:500 11px/14px var(--font-ui); letter-spacing:normal; text-transform:none; padding:0 12px 6px; color:var(--muted); }
  .drawer :global(nav ul) { gap:0; overflow:visible; }
  .drawer :global(nav button) { position:relative; block-size:48px; border:0; border-radius:12px; font:500 15px var(--font-ui); color:var(--ink); outline-offset:-2px; }
  .drawer :global(.nav-left) { gap:12px; }
  .drawer :global(.nav-left svg) { color:var(--secondary); }
  .drawer :global(nav button:is(:hover,:active)) { background:var(--surface-raised); }
  .drawer :global(nav button.active) { background:color-mix(in srgb,var(--accent) 14%,transparent); box-shadow:none; }
  .drawer :global(nav button.active)::before { content:""; position:absolute; left:0; width:3px; height:24px; border-radius:2px; background:var(--accent); }
  .drawer :global(.active svg) { color:var(--accent-text); }
  .drawer :global(.nav-meta) { display:flex; align-items:center; gap:8px; font-size:12px; font-variant-numeric:tabular-nums; color:var(--secondary); }
  .drawer :global(.nav-meta i) { width:7px; height:7px; border-radius:50%; background:var(--warn); }
  .drawer :global(.nav-meta i.failing) { background:var(--danger); }
  footer { padding:8px 12px 4px; border-top:1px solid var(--line); }
  .tools { justify-content:space-between; padding-inline-start:8px; }
  .languages { display:grid; grid-template-columns:repeat(2,48px); padding:2px; border-radius:10px; background:var(--surface-raised); }
  .languages button { font-size:13px; border-radius:8px; }
  .languages [aria-pressed=true] { color:var(--ink); background:var(--surface); }
  small { display:block; font-size:12px; line-height:16px; color:var(--muted); margin:6px 12px 2px; }
  .logout { flex:1; justify-content:start; gap:12px; padding-inline:12px; }
  .logout:is(:hover,:active) { color:var(--danger-text); }
  .overflow { position:relative; }
  .cache { position:absolute; right:0; bottom:100%; white-space:nowrap; padding-inline:16px; border:1px solid var(--control-border); background:var(--surface); }
  @media (max-height: 680px) {
    .drawer :global(.nav-section) { margin-block-start:6px; }
    .drawer :global(nav button) { block-size:44px; }
    .drawer :global(.nav-section-label) { padding-block-end:2px; }
    footer { padding-block:4px 0; }
    small { margin-block:4px 0; }
  }
</style>
