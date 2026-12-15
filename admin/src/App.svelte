<script lang="ts">
  import Logo from "./Logo.svelte";
  import { onDestroy, onMount, tick } from "svelte";
  import { copyText } from "./clipboard";
  import {
    Activity,
    ChartColumn,
    Contrast,
    Globe,
    KeyRound,
    Layers3,
    LogOut,
    Menu,
    Search,
    Server,
    ShieldCheck,
    Wrench,
  } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { loadConfig, ApiError, type AccountTestResult } from "./api";
  import { clearAdminCache, hydrateConfigFromCache, readAdminCache, writeAdminCache } from "./cache";
  import CommandPalette, { type PageId } from "./CommandPalette.svelte";
  import Dashboard from "./Dashboard.svelte";
  import Drawer from "./Drawer.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import OverflowMenu from "./OverflowMenu.svelte";
  import { getProviderHealth } from "./health";
  import Skeleton from "./Skeleton.svelte";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";
  import { currentLocale } from "./locale";
  import * as m from "./paraglide/messages.js";
  import { setLocale } from "./paraglide/runtime.js";

  const root = document.documentElement;
  let theme = $state<"light" | "dark">(root.dataset.theme === "dark" ? "dark" : "light");

  const initialCache = readAdminCache();
  let config = $state<AdminConfig | null>(initialCache ? hydrateConfigFromCache(initialCache) : null);
  let loading = $state(!initialCache);
  let loadError = $state("");
  let notice = $state("");
  let activePage = $state<PageId>("dashboard");
  let cmdOpen = $state(false);
  let liveEnabled = $state(true);
  let drawerOpen = $state(false);
  let menuButton = $state<HTMLButtonElement>();
  let previousFocus: HTMLElement | null;
  let confirmation = $state<"logout" | "cache">();
  let refreshing = $state(false);
  let routeToModel = $state("");
  let testResults = $state<Record<string, AccountTestResult>>({});
  let locale = $state(currentLocale());

  let request: AbortController | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function showNotice(text: string) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = ""; }, 3000);
  }


  async function reload(silent = false, options?: { refresh?: boolean }, attempt = -1) {
    clearTimeout(retryTimer);
    if (silent && request) return false;
    request?.abort();
    const controller = request = new AbortController();
    if (!silent) refreshing = true;
    if (config === null) loading = true;
    loadError = "";
    try {
      const next = await loadConfig(controller.signal, options);
      if (controller.signal.aborted) return false;
      config = next;
      writeAdminCache(next);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      loadError = error instanceof Error ? error.message : m.common_load_failed();
      if (!config && attempt >= 0 && attempt < 3) {
        const wait = Math.max(1000 * 2 ** attempt, error instanceof ApiError ? error.retryAfterMs : 0);
        retryTimer = setTimeout(() => void reload(false, undefined, attempt + 1), wait);
      }
      return false;
    } finally {
      if (request === controller) { request = undefined; refreshing = false; loading = false; }
    }
  }

  function loadWithRetry() {
    return reload(false, undefined, 0);
  }

  function ask(action: "logout" | "cache") {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    confirmation = action;
  }

  async function dismissConfirmation() {
    confirmation = undefined;
    await tick();
    previousFocus?.focus();
  }

  async function confirmAction() {
    clearAdminCache();
    if (confirmation === "cache") {
      await dismissConfirmation();
      showNotice(m.cache_done());
      return;
    }
    const focusTarget = drawerOpen ? menuButton : previousFocus;
    confirmation = undefined;
    clearTimeout(retryTimer);
    drawerOpen = false;
    request?.abort();
    testResults = {};
    liveEnabled = false;
    config = null;
    loading = false;
    loadError = m.common_cache_cleared();
    await tick();
    focusTarget?.focus({preventScroll:true});
  }

  function toggleTheme() {
    theme = theme === "dark" ? "light" : "dark";
    root.dataset.theme = theme;
    try {
      localStorage.setItem("anyrouter-theme", theme);
    } catch {
      // The theme still changes for this page when storage is unavailable.
    }
  }

  function handleKeyDown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (!document.querySelector("dialog[open]") || cmdOpen) cmdOpen = !cmdOpen;
    }
  }

  async function copyModel(modelId: string) {
    const copied = await copyText(modelId);
    showNotice(copied ? m.common_copied_model({ modelId }) : m.copy_failed());
    return copied;
  }

  $effect(() => {
    clearInterval(pollTimer);
    if (config && liveEnabled && activePage === "dashboard") {
      pollTimer = setInterval(() => {
        if (!document.hidden) void reload(true);
      }, 15000);
    }
    return () => clearInterval(pollTimer);
  });

  onMount(() => {
    void loadWithRetry();
    window.addEventListener("keydown", handleKeyDown);
  });

  onDestroy(() => {
    clearTimeout(retryTimer);
    request?.abort();
    window.removeEventListener("keydown", handleKeyDown);
    clearInterval(pollTimer);
    clearTimeout(noticeTimer);
  });

  const headerProps: HeaderProps = $derived({
    liveEnabled,
    refreshing,
    notice,
    onToggleLive: () => { liveEnabled = !liveEnabled; },
    onRefresh: () => void reload(),
  });

  type NavItem = { id: PageId; label: string; icon: typeof Activity };
  const navSections: { labelKey: string; label: string; items: NavItem[] }[] = $derived([
    { labelKey: "monitor", label: m.nav_section_monitor(), items: [
      { id: "dashboard", label: m.sidebar_dashboard(), icon: Activity },
      { id: 'costs', label: m.cost_title(), icon: ChartColumn },
    ] },
    { labelKey: "setup", label: m.nav_section_setup(), items: [
      { id: "setup", label: m.sidebar_agent_setup(), icon: Wrench },
      { id: "accounts", label: m.sidebar_providers(), icon: Server },
      { id: "models", label: m.sidebar_models(), icon: Search },
      { id: "combos", label: m.sidebar_combos(), icon: Layers3 },
      { id: "keys", label: m.sidebar_router_keys(), icon: KeyRound },
    ] },
    { labelKey: "features", label: m.nav_section_features(), items: [
      { id: "webfetch", label: m.sidebar_webfetch(), icon: Globe },
      { id: "tokensaver", label: m.token_saver_title(), icon: ShieldCheck },
    ] },
  ]);
</script>

<svelte:head><meta name="theme-color" content={theme === "dark" ? "#0e0f11" : "#fafafa"}/></svelte:head>
<div class="shell">
  <a class="skip-link" href="#content">{m.common_skip_to_content()}</a>
  <aside class="rail">
    <div class="rail-top">
      <Logo/>
      <span class="brand-tag">v1</span>
    </div>

    <button bind:this={menuButton} type="button" class="cmd-trigger rail-menu-btn" aria-label={m.common_nav_label()} aria-expanded={drawerOpen} aria-haspopup="dialog" onclick={() => { drawerOpen = true; }}>
      <Menu size={18} strokeWidth={1.5} aria-hidden="true" />
    </button>

    <button type="button" class="cmd-trigger" onclick={() => { cmdOpen = true; }} aria-label={m.common_jump_or_search()}>
      <span class="cmd-trigger-left">
        <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        <span class="cmd-trigger-text">{m.common_jump_or_search()}</span>
      </span>
      <span class="keycap">Ctrl K</span>
    </button>

    {#snippet navigation(close?: () => void)}
    <nav aria-label={m.common_nav_label()}>
      {#each navSections as section (section.labelKey)}
        <div class="nav-section">
          <div class="nav-section-label">{section.label}</div>
          <ul>
            {#each section.items as item (item.id)}
              <li>
                <button
                  type="button"
                  class={activePage === item.id ? "active" : ""}
                  aria-describedby={close && config && (item.id === "accounts" || item.id === "combos") ? `drawer-${item.id}` : undefined}
                  aria-current={activePage === item.id ? "page" : undefined}
                  onclick={() => { activePage = item.id; close?.(); }}
                >
                  <span class="nav-left"><item.icon size={close ? 20 : 16} strokeWidth={1.5} aria-hidden="true" /> {item.label}</span>
                  {#if close && config && item.id === "accounts"}
                    {@const states = config.accounts.map(a => getProviderHealth(a,testResults[a.id],config?.recentLogs).health)}
                    <span id="drawer-accounts" class="nav-meta" aria-hidden="true">
                      {#if states.includes("dead")}<i class="failing" title={m.status_failing()}></i><span class="visually-hidden">{m.status_failing()}</span>
                      {:else if states.includes("warn")}<i title={m.status_slow()}></i><span class="visually-hidden">{m.status_slow()}</span>{/if}
                      {config.accounts.length}
                    </span>
                  {:else if close && config && item.id === "combos"}
                    <span id="drawer-combos" class="nav-meta" aria-hidden="true">{config.combos.length}</span>
                  {/if}
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/each}
    </nav>
    {/snippet}
    <div class="desktop-nav">
    {@render navigation()}
    <div class="rail-footer-group">
      <div class="lang-switch" role="group" aria-label={m.language_label()}>
        <button type="button" aria-pressed={locale === "en"} onclick={() => setLocale("en")}>EN</button>
        <span class="lang-switch-sep" aria-hidden="true">|</span>
        <button type="button" aria-pressed={locale === "id"} onclick={() => setLocale("id")}>ID</button>
      </div>
      <button type="button" class="button quiet rail-footer-btn" onclick={toggleTheme} title={m.common_theme_toggle_title()}>
        <Contrast class="rail-theme-icon" size={16} strokeWidth={1.5} aria-hidden="true" />
        <span class="rail-btn-label">{theme === "dark" ? m.common_theme_to_light() : m.common_theme_to_dark()}</span>
      </button>
      <div class="desktop-actions">
      <button type="button" class="button quiet rail-footer-btn" onclick={() => ask("logout")} title={m.common_logout()} aria-label={m.common_logout()}>
        <LogOut size={16} strokeWidth={1.5} aria-hidden="true" /><span class="rail-btn-label"> {m.common_logout()}</span>
      </button>
      <OverflowMenu label={m.cache_clear()} action={() => ask("cache")}/>
      </div>
      <div class="rail-meta">
        <span class="rail-auth-label">
          <ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" /> {m.common_basic_auth()}
        </span>
        <span class="mono">/v1</span>
      </div>
    </div>
    </div>
    {#if drawerOpen && menuButton}
      <Drawer {navigation} {theme} {locale} {toggleTheme} {setLocale} trigger={menuButton}
        onAction={ask} onClose={() => drawerOpen = false}/>
    {/if}
  </aside>

  <main class="content" id="content" tabindex="-1">
    {#if !config}
      <PageBar
        title={m.dashboard_title()}
        description={m.dashboard_description()}
        {...headerProps}
      />
      {#if loadError && !loading}
        <div class="error-panel">
          <p role="alert">{loadError}</p>
          <button type="button" class="button" onclick={() => void loadWithRetry()}>{m.common_retry()}</button>
        </div>
      {:else}
        <div class="loading" aria-busy="true">
          <Skeleton />
          <p>{m.common_loading_config()}</p>
        </div>
      {/if}
    {:else}
      {#if loadError}
        <div class="error-panel" style="margin-block-end: 16px;">
          <p role="alert">{loadError}</p>
          <button type="button" class="button" onclick={() => void reload()}>{m.common_retry()}</button>
        </div>
      {/if}
      {#if activePage === "dashboard"}
        <Dashboard {config} header={headerProps}
          onNavigate={(page) => { activePage = page; }} />
      {:else if activePage === 'costs'}
        {#await import('./CostsPage.svelte') then {default:CostsPage}}
          <CostsPage header={headerProps} />
        {/await}
      {:else if activePage === "tokensaver"}
        {#await import('./TokenSaverPage.svelte') then {default:TokenSaverPage}}
        <TokenSaverPage {config} header={headerProps}
          onSaved={(settings) => { if (config) config.tokenSaver = settings; }} />
        {/await}
      {:else if activePage === "accounts"}
        {#await import('./ProvidersPage.svelte') then {default:ProvidersPage}}
        <ProvidersPage
          {config}
          {testResults}
          header={headerProps}
          refreshingModels={refreshing}
          onRefreshModels={async () => { if (await reload(false, { refresh: true })) showNotice(m.providers_models_refreshed()); }}
          onTestResult={(accountId, result) => { testResults = { ...testResults, [accountId]: { ...result, checkedAt: Date.now() } }; }}
          onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }}
        />
        {/await}
      {:else if activePage === "models"}
        {#await import('./ModelsPage.svelte') then {default:ModelsPage}}
        <ModelsPage
          {config}
          header={headerProps}
          refreshing={refreshing}
          onRefresh={async () => { if (await reload(false, { refresh: true })) showNotice(m.models_catalog_refreshed()); }}
          onCopyModel={copyModel}
          onRouteModel={(modelId) => { routeToModel = modelId; activePage = "combos"; }}
        />
        {/await}
      {:else if activePage === "combos"}
        {#await import('./CombosPage.svelte') then {default:CombosPage}}
        <CombosPage {config} {testResults} header={headerProps} routeModel={routeToModel} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
        {/await}
      {:else if activePage === "keys"}
        {#await import('./KeysPage.svelte') then {default:KeysPage}}
        <KeysPage {config} header={headerProps} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
        {/await}
      {:else if activePage === "webfetch"}
        {#await import('./WebFetchPage.svelte') then {default:WebFetchPage}}
        <WebFetchPage {config} header={headerProps} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
        {/await}
      {:else if activePage === "setup"}
        {#await import('./AgentSetupPage.svelte') then {default:AgentSetupPage}}
        <AgentSetupPage
          {config}
          header={headerProps}
          onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }}
          onNotify={showNotice}
        />
        {/await}
      {/if}
    {/if}
  </main>
</div>

{#if confirmation}
  <ConfirmDialog title={confirmation === "logout" ? m.common_logout() : m.cache_clear()}
    description={confirmation === "logout" ? m.logout_confirm() : m.cache_confirm()}
    busy={false} error="" onClose={dismissConfirmation} onConfirm={confirmAction}/>
{/if}

<CommandPalette
  open={cmdOpen}
  {config}
  onClose={() => { cmdOpen = false; }}
  onNavigate={(page) => { activePage = page; }}
  onCopyModel={copyModel}
/>
