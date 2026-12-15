<script lang="ts">
  import { tick } from "svelte";
  import { Activity, Copy, Globe, KeyRound, Layers3, Search, Server } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import * as m from "./paraglide/messages.js";

  export type PageId = "dashboard" | "costs" | "accounts" | "models" | "combos" | "keys" | "webfetch" | "tokensaver" | "setup";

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
  function openPalette(node: HTMLDialogElement) {
    node.showModal();
    return { destroy: () => node.close() };
  }

  $effect(() => {
    if (open) {
      query = "";
      selectedIndex = 0;
      tick().then(() => inputEl?.focus());
    }
  });

  let allItems = $derived.by<CommandItem[]>(() => {
    const pages: CommandItem[] = [
      { id: "page-dashboard", group: m.command_palette_group_pages(), title: m.sidebar_dashboard(), meta: m.command_palette_page_dashboard_meta(), icon: "page", action: () => onNavigate("dashboard") },
      { id: "page-setup", group: m.command_palette_group_pages(), title: m.sidebar_agent_setup(), meta: m.command_palette_page_setup_meta(), icon: "page", action: () => onNavigate("setup") },
      { id: 'page-costs', group: m.command_palette_group_pages(), title: m.cost_title(), meta: m.cost_prices(), icon: 'page', action: () => onNavigate('costs') },
      { id: "page-accounts", group: m.command_palette_group_pages(), title: m.sidebar_providers(), meta: m.command_palette_page_accounts_meta({ count: config?.accounts.length ?? 0 }), icon: "page", action: () => onNavigate("accounts") },
      { id: "page-models", group: m.command_palette_group_pages(), title: m.sidebar_models(), meta: m.command_palette_page_models_meta({ count: config?.discoveredModels.length ?? 0 }), icon: "page", action: () => onNavigate("models") },
      { id: "page-combos", group: m.command_palette_group_pages(), title: m.combos_title(), meta: m.command_palette_page_combos_meta({ count: config?.combos.length ?? 0 }), icon: "page", action: () => onNavigate("combos") },
      { id: "page-keys", group: m.command_palette_group_pages(), title: m.sidebar_router_keys(), meta: m.command_palette_page_keys_meta({ count: config?.keys.length ?? 0 }), icon: "page", action: () => onNavigate("keys") },
      { id: "page-webfetch", group: m.command_palette_group_pages(), title: m.sidebar_webfetch(), meta: config?.firecrawlConfigured ? m.command_palette_webfetch_configured() : m.command_palette_webfetch_unconfigured(), icon: "page", action: () => onNavigate("webfetch") },
      { id: "page-tokensaver", group: m.command_palette_group_pages(), title: m.token_saver_title(), meta: config?.tokenSaver.enabled ? m.command_palette_webfetch_configured() : m.command_palette_webfetch_unconfigured(), icon: "page", action: () => onNavigate("tokensaver") },
    ];

    const combos: CommandItem[] = (config?.combos ?? []).map((c) => ({
      id: `combo-${c.id}`,
      group: m.command_palette_group_combos(),
      title: c.id,
      meta: m.command_palette_combo_meta({ count: c.routes.length }),
      icon: "combo",
      action: () => onNavigate("combos"),
    }));

    const keys: CommandItem[] = (config?.keys ?? []).map((k) => ({
      id: `key-${k.id}`,
      group: m.command_palette_group_keys(),
      title: k.label,
      meta: k.revokedAt ? m.command_palette_key_revoked() : m.command_palette_key_active(),
      icon: "key",
      action: () => onNavigate("keys"),
    }));

    const accounts: CommandItem[] = (config?.accounts ?? []).map((a) => ({
      id: `acc-${a.id}`,
      group: m.command_palette_group_providers(),
      title: a.label,
      meta: a.provider,
      icon: "account",
      action: () => onNavigate("accounts"),
    }));

    const models: CommandItem[] = (config?.discoveredModels ?? []).map((modelId) => ({
      id: `model-${modelId}`,
      group: m.command_palette_group_models(),
      title: modelId,
      meta: m.command_palette_model_meta(),
      icon: "model",
      action: () => onCopyModel(modelId),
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
    if (event.key === "ArrowDown") {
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
    <dialog class="cmd-dialog" aria-label={m.command_palette_aria()} onclose={onClose} closedby="any"
      use:openPalette>
      <div class="cmd-input-row">
        <Search size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          aria-label={m.command_palette_placeholder()}
          placeholder={m.command_palette_placeholder()}
          onkeydown={onKeyDown}
        />
        <button class="keycap" type="button" aria-label={m.common_close_dialog()} onclick={onClose}>Esc</button>
      </div>
      <div class="cmd-list">
        {#if filtered.length === 0}
          <div class="cmd-empty">{m.command_palette_empty()}</div>
        {:else}
          {#each filtered as item, idx (item.id)}
            {#if idx === 0 || filtered[idx - 1]?.group !== item.group}
              <div class="cmd-group-label">{item.group}</div>
            {/if}
            <button
              type="button"
              aria-current={idx === selectedIndex ? "true" : undefined}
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
                {:else if item.id === "page-webfetch"}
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
    </dialog>
{/if}
