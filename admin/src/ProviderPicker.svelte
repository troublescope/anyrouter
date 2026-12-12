<script lang="ts">
  import { Search } from "lucide-svelte";
  import { providerLabels } from "./health";
  import * as m from "./paraglide/messages.js";

  interface Props {
    providers: string[];
    value: string;
    disabled?: boolean;
    onSelect: (providerId: string) => void;
  }

  let { providers, value, disabled = false, onSelect }: Props = $props();

  let query = $state("");
  let gridEl: HTMLDivElement | undefined = $state();

  const oauthProviders = new Set(["freepi", "antigravity"]);

  function authKind(id: string): string {
    return oauthProviders.has(id) ? m.provider_picker_auth_oauth() : m.provider_picker_auth_api_key();
  }

  function isOAuth(id: string): boolean {
    return oauthProviders.has(id);
  }

  let items = $derived(
    providers.map((id) => ({
      id,
      name: providerLabels[id] ?? id,
      auth: authKind(id),
    })),
  );

  let filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.auth.toLowerCase().includes(q) || item.id.toLowerCase().includes(q) || (isOAuth(item.id) ? "oauth" : "api key").includes(q),
    );
  });

  function focusCard(index: number) {
    if (!gridEl) return;
    const buttons = gridEl.querySelectorAll<HTMLButtonElement>("[role='radio']");
    const target = buttons[index];
    if (target) {
      target.focus();
      const id = target.dataset.provider;
      if (id) onSelect(id);
    }
  }

  function getColumnCount(): number {
    if (!gridEl) return 3;
    const cols = getComputedStyle(gridEl).gridTemplateColumns.split(" ").filter(Boolean).length;
    return Math.max(1, cols);
  }

  function handleGridKeyDown(event: KeyboardEvent, index: number) {
    const count = filtered.length;
    if (count === 0) return;
    const cols = getColumnCount();
    let next: number | null = null;

    if (event.key === "ArrowRight") next = (index + 1) % count;
    else if (event.key === "ArrowLeft") next = (index - 1 + count) % count;
    else if (event.key === "ArrowDown") next = Math.min(count - 1, index + cols);
    else if (event.key === "ArrowUp") next = Math.max(0, index - cols);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;

    if (next !== null) {
      event.preventDefault();
      focusCard(next);
    }
  }
</script>

{#if disabled}
  <div class="provider-card selected static" aria-label={m.provider_picker_selected_aria()}>
    <span class="provider-logo" aria-hidden="true">
      {@render logo(value)}
    </span>
    <span class="provider-card-body">
      <span class="provider-card-name">{providerLabels[value] ?? value}</span>
      <span class={`provider-auth-tag${isOAuth(value) ? " oauth" : ""}`}>
        {authKind(value)}
      </span>
    </span>
  </div>
{:else}
  <div class="provider-picker">
    <div class="provider-search-wrap">
      <Search size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
      <input
        type="search"
        class="provider-search-input"
        bind:value={query}
        placeholder={m.provider_picker_search_placeholder()}
        aria-label={m.provider_picker_search_aria()}
        onkeydown={(e) => {
          if (e.key === "ArrowDown" && filtered.length > 0) {
            e.preventDefault();
            focusCard(0);
          }
        }}
      />
    </div>

    {#if filtered.length === 0}
      <p class="provider-empty">{m.provider_picker_empty({ query: query.trim() })}</p>
    {:else}
      <div class="provider-grid" role="radiogroup" aria-label={m.provider_picker_radio_group_aria()} bind:this={gridEl}>
        {#each filtered as item, index (item.id)}
          {@const selected = value === item.id}
          <button
            type="button"
            role="radio"
            aria-checked={selected}
            data-provider={item.id}
            tabindex={selected || (index === 0 && !filtered.some((f) => f.id === value)) ? 0 : -1}
            class={`provider-card${selected ? " selected" : ""}`}
            onclick={() => onSelect(item.id)}
            onkeydown={(e) => handleGridKeyDown(e, index)}
          >
            <span class="provider-logo" aria-hidden="true">
              {@render logo(item.id)}
            </span>
            <span class="provider-card-body">
              <span class="provider-card-name">{item.name}</span>
              <span class={`provider-auth-tag${isOAuth(item.id) ? " oauth" : ""}`}>
                {item.auth}
              </span>
            </span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/if}

{#snippet logo(id: string)}
  {#if id === "openai"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="10" cy="10" r="3.2" />
      <path d="M10 2.5v4.3M16.5 6.25l-3.7 2.15M16.5 13.75l-3.7-2.15M10 17.5v-4.3M3.5 13.75l3.7-2.15M3.5 6.25l3.7 2.15" />
    </svg>
  {:else if id === "anthropic"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4.5 15.5L8.7 4.5h2.6l4.2 11M6.4 11.5h7.2" />
    </svg>
  {:else if id === "openrouter"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="4.5" cy="10" r="2" />
      <circle cx="15.5" cy="5.5" r="2" />
      <circle cx="15.5" cy="14.5" r="2" />
      <path d="M6.5 10h3l4-4.5M9.5 10l4 4.5" />
    </svg>
  {:else if id === "agentrouter"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <rect x="3.5" y="3.5" width="5" height="5" rx="1" />
      <rect x="11.5" y="11.5" width="5" height="5" rx="1" />
      <path d="M8.5 6h4a2 2 0 0 1 2 2v3.5M6 8.5V12a2 2 0 0 0 2 2h3.5" />
    </svg>
  {:else if id === "opencode"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M7 6L3.5 10 7 14M13 6l3.5 4-3.5 4M11 4.5l-2 11" />
    </svg>
  {:else if id === "freepi"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4.5 6.5h11M7.5 6.5v9M12.5 6.5v7.5a1.5 1.5 0 0 0 2.5 1.1" />
    </svg>
  {:else if id === "fortytwo"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 5.5v5h5M8 5.5v9M12 7a2 2 0 0 1 4 0c0 2-4 3.5-4 7.5h4" />
    </svg>
  {:else if id === "megaseek"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="10,3 16.5,14.5 3.5,14.5" />
      <circle cx="10" cy="11" r="1.5" />
    </svg>
  {:else if id === "nvidia"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3.5 10c2.2-3.5 5.2-5 8.5-5 3 0 4.5 2 4.5 5s-1.5 5-4.5 5c-3.3 0-6.3-1.5-8.5-5z" />
      <circle cx="11.5" cy="10" r="2" />
    </svg>
  {:else if id === "numes"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5 15V5l10 10V5" />
    </svg>
  {:else if id === "pirouter"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 5h12M8 5v10M12 5v10" />
    </svg>
  {:else if id === "antigravity"}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 3.5L15.5 15.5M10 3.5L4.5 15.5" />
      <ellipse cx="10" cy="11.5" rx="6.5" ry="2.5" transform="rotate(-15 10 11.5)" />
    </svg>
  {:else}
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <rect x="4" y="4" width="12" height="12" rx="2.5" />
      <circle cx="10" cy="10" r="2" />
    </svg>
  {/if}
{/snippet}
