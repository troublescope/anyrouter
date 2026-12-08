<script lang="ts">
  import { tick } from "svelte";
  import { Activity, Copy, Globe, KeyRound, Layers3, Search, Server } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";

  export type PageId = "dashboard" | "accounts" | "models" | "combos" | "keys" | "webfetch" | "skills" | "setup";

  interface CommandItem {
    id: string;
    group: string;
    title: string;
    meta: string;
    icon: "page" | "model" | "combo" | "key" | "account";
    action: () => void;
  }

  interface Props {
    open: boolean;
    config: AdminConfig | null;
    onClose: () => void;
    onNavigate: (page: PageId) => void;
    onCopyModel: (modelId: string) => void;
  }

  let { open, config, onClose, onNavigate, onCopyModel }: Props = $props();

  let query = $state("");
  let selectedIndex = $state(0);
  let inputEl: HTMLInputElement | undefined = $state();

  $effect(() => {
    if (open) {
      query = "";
      selectedIndex = 0;
      tick().then(() => inputEl?.focus());
    }
  });

  let allItems = $derived.by<CommandItem[]>(() => {
    const pages: CommandItem[] = [
      { id: "page-dashboard", group: "Pages", title: "Dashboard", meta: "Overview", icon: "page", action: () => onNavigate("dashboard") },
      { id: "page-accounts", group: "Pages", title: "Providers", meta: `${config?.accounts.length ?? 0} accounts`, icon: "page", action: () => onNavigate("accounts") },
      { id: "page-models", group: "Pages", title: "Models", meta: `${config?.discoveredModels.length ?? 0} discovered`, icon: "page", action: () => onNavigate("models") },
      { id: "page-combos", group: "Pages", title: "Model combos", meta: `${config?.combos.length ?? 0} aliases`, icon: "page", action: () => onNavigate("combos") },
      { id: "page-keys", group: "Pages", title: "Router keys", meta: `${config?.keys.length ?? 0} keys`, icon: "page", action: () => onNavigate("keys") },
      { id: "page-webfetch", group: "Pages", title: "WebFetch", meta: config?.firecrawlConfigured ? "Configured" : "Unconfigured", icon: "page", action: () => onNavigate("webfetch") },
      { id: "page-skills", group: "Pages", title: "Skills", meta: "SKILL.md", icon: "page", action: () => onNavigate("skills") },
      { id: "page-setup", group: "Pages", title: "Agent setup", meta: "Tools", icon: "page", action: () => onNavigate("setup") },
    ];

    const combos: CommandItem[] = (config?.combos ?? []).map((c) => ({
      id: `combo-${c.id}`,
      group: "Combos",
      title: c.id,
      meta: `${c.routes.length} routes`,
      icon: "combo",
      action: () => onNavigate("combos"),
    }));

    const keys: CommandItem[] = (config?.keys ?? []).map((k) => ({
      id: `key-${k.id}`,
      group: "Router keys",
      title: k.label,
      meta: k.revokedAt ? "Revoked" : "Active",
      icon: "key",
      action: () => onNavigate("keys"),
    }));

    const accounts: CommandItem[] = (config?.accounts ?? []).map((a) => ({
      id: `acc-${a.id}`,
      group: "Providers",
      title: a.label,
      meta: a.provider,
      icon: "account",
      action: () => onNavigate("accounts"),
    }));

    const models: CommandItem[] = (config?.discoveredModels ?? []).map((m) => ({
      id: `model-${m}`,
      group: "Models (click to copy)",
      title: m,
      meta: "Copy ID",
      icon: "model",
      action: () => onCopyModel(m),
    }));

    return [...pages, ...combos, ...keys, ...accounts, ...models];
  });

  let filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? allItems.filter(
          (item) => item.title.toLowerCase().includes(q) || item.meta.toLowerCase().includes(q),
        )
      : allItems.slice(0, 18);
    return list.slice(0, 24);
  });

  $effect(() => {
    if (selectedIndex >= filtered.length) {
      selectedIndex = Math.max(0, filtered.length - 1);
    }
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      selectedIndex = filtered.length ? (selectedIndex + 1) % filtered.length : 0;
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      selectedIndex = filtered.length ? (selectedIndex - 1 + filtered.length) % filtered.length : 0;
    } else if (event.key === "Enter") {
      const target = filtered[selectedIndex];
      if (target) {
        event.preventDefault();
        target.action();
        onClose();
      }
    }
  }
</script>

{#if open}
  <div
    class="cmd-backdrop"
    role="presentation"
    onclick={(e) => { if (e.target === e.currentTarget) onClose(); }}
  >
    <div class="cmd-dialog" role="dialog" aria-modal="true" aria-label="Command palette">
      <div class="cmd-input-row">
        <Search size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          placeholder="Search models, keys, combos, or jump to page"
          onkeydown={onKeyDown}
        />
        <span class="keycap">Esc</span>
      </div>
      <div class="cmd-list" role="listbox">
        {#if filtered.length === 0}
          <div class="cmd-empty">No matching models, keys, or pages.</div>
        {:else}
          {#each filtered as item, idx (item.id)}
            {#if idx === 0 || filtered[idx - 1]?.group !== item.group}
              <div class="cmd-group-label">{item.group}</div>
            {/if}
            <button
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              class={`cmd-item${idx === selectedIndex ? " selected" : ""}`}
              onclick={() => { item.action(); onClose(); }}
              onmouseenter={() => { selectedIndex = idx; }}
            >
              <span class="cmd-item-left">
                {#if item.icon === "model"}
                  <Copy size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {:else if item.icon === "combo"}
                  <Layers3 size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {:else if item.icon === "key"}
                  <KeyRound size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {:else if item.icon === "account"}
                  <Server size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {:else if item.title === "WebFetch"}
                  <Globe size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {:else}
                  <Activity size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                {/if}
                <span class={`cmd-item-title${item.icon === "model" || item.icon === "combo" ? " mono" : ""}`}>
                  {item.title}
                </span>
              </span>
              <span class="cmd-item-meta">{item.meta}</span>
            </button>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{/if}
