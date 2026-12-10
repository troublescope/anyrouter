<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    Activity,
    BookOpen,
    Contrast,
    Globe,
    KeyRound,
    Layers3,
    LogOut,
    Search,
    Server,
    ShieldCheck,
    Wrench,
  } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { loadConfig, ApiError, type AccountTestResult } from "./api";
  import { clearAdminCache, hydrateConfigFromCache, readAdminCache, writeAdminCache } from "./cache";
  import AgentSetupPage from "./AgentSetupPage.svelte";
  import CommandPalette, { type PageId } from "./CommandPalette.svelte";
  import CombosPage from "./CombosPage.svelte";
  import Dashboard from "./Dashboard.svelte";
  import KeysPage from "./KeysPage.svelte";
  import ModelsPage from "./ModelsPage.svelte";
  import PageHeader, { type HeaderProps } from "./PageHeader.svelte";
  import ProvidersPage from "./ProvidersPage.svelte";
  import SkillsPage from "./SkillsPage.svelte";
  import WebFetchPage from "./WebFetchPage.svelte";
  import { currentLocale } from "./locale";
  import * as m from "./paraglide/messages.js";
  import { setLocale } from "./paraglide/runtime.js";

  const root = document.documentElement;
  let theme = $state<"light" | "dark">(root.dataset.theme === "dark" ? "dark" : "light");

  const initialCache = readAdminCache();
  let config = $state<AdminConfig | null>(initialCache ? hydrateConfigFromCache(initialCache) : null);
  let loading = $state(config === null);
  let loadError = $state("");
  let notice = $state("");
  let activePage = $state<PageId>("dashboard");
  let cmdOpen = $state(false);
  let liveEnabled = $state(true);
  let livePulse = $state(false);
  let refreshing = $state(false);
  let testResults = $state<Record<string, AccountTestResult>>({});
  let locale = $state(currentLocale());

  let lastRequestId: string | null = null;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  function showNotice(text: string) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = ""; }, 3000);
  }

  function triggerPulse() {
    livePulse = true;
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => { livePulse = false; }, 2500);
  }

  async function reload(silent = false, options?: { refresh?: boolean }) {
    if (!silent) refreshing = true;
    if (config === null) loading = true;
    loadError = "";
    try {
      const next = await loadConfig(undefined, options);
      const newestId = next.recentLogs[0]?.requestId ?? null;
      if (newestId && lastRequestId && newestId !== lastRequestId) {
        triggerPulse();
      }
      lastRequestId = newestId;
      config = next;
      writeAdminCache(next);
    } catch (error) {
      loadError = error instanceof Error ? error.message : m.common_load_failed();
    } finally {
      refreshing = false;
      if (config === null && !loadError) loading = true;
      else if (config !== null) loading = false;
      else loading = false;
    }
  }

  function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function loadWithRetry() {
    const backoffs = [1000, 2000, 4000];
    for (let attempt = 0; ; attempt++) {
      loading = config === null;
      try {
        await reload();
        if (config !== null) { loading = false; return; }
        if (!loadError) { loading = false; return; }
        throw new Error(loadError);
      } catch (error) {
        if (attempt >= backoffs.length) { loading = false; return; }
        let wait = backoffs[attempt] ?? 1000;
        if (error instanceof ApiError && error.retryAfterMs > 0) wait = Math.max(wait, error.retryAfterMs);
        await delay(wait);
      }
    }
  }

  function handleLogout() {
    clearAdminCache();
    liveEnabled = false;
    config = null;
    loading = false;
    loadError = m.common_cache_cleared();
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
      cmdOpen = !cmdOpen;
    }
  }

  function copyModel(modelId: string) {
    void navigator.clipboard?.writeText(modelId).then(() => {
      showNotice(m.common_copied_model({ modelId }));
    }).catch(() => {});
  }

  $effect(() => {
    clearInterval(pollTimer);
    if (liveEnabled) {
      pollTimer = setInterval(() => {
        if (!document.hidden) void reload(true);
      }, 5000);
    }
    return () => clearInterval(pollTimer);
  });

  onMount(() => {
    void loadWithRetry();
    window.addEventListener("keydown", handleKeyDown);
  });

  onDestroy(() => {
    window.removeEventListener("keydown", handleKeyDown);
    clearInterval(pollTimer);
    clearTimeout(pulseTimer);
    clearTimeout(noticeTimer);
  });

  const headerProps: HeaderProps = $derived({
    liveEnabled,
    refreshing,
    notice,
    onToggleLive: () => { liveEnabled = !liveEnabled; },
    onRefresh: () => void reload(),
  });
</script>

<div class="shell">
  <a class="skip-link" href="#content">{m.common_skip_to_content()}</a>

  <aside class="rail">
    <div class="rail-top">
      <div class="brand">
        <span class="brand-mark">
          <svg viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false">
            <rect width="64" height="64" rx="16" fill="#0F2A27" />
            <path d="M21 32h8c6 0 6-14 14-14M29 32h14M29 32c6 0 6 14 14 14" stroke="#2DD4BF" stroke-width="3.5" stroke-linecap="round" />
            <circle cx="16" cy="32" r="5" fill="#2DD4BF" />
            <circle cx="47" cy="18" r="3.5" fill="#5EEAD4" />
            <circle cx="47" cy="32" r="3.5" fill="#5EEAD4" />
            <circle cx="47" cy="46" r="3.5" fill="#5EEAD4" />
          </svg>
        </span>
        <span class="brand-word"><span class="brand-any">any</span><span class="brand-router">router</span></span>
      </div>
      <span class="brand-tag">v1</span>
    </div>

    <button type="button" class="cmd-trigger" onclick={() => { cmdOpen = true; }} aria-label={m.common_jump_or_search()}>
      <span class="cmd-trigger-left">
        <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        <span class="cmd-trigger-text">{m.common_jump_or_search()}</span>
      </span>
      <span class="keycap">Ctrl K</span>
    </button>

    <nav aria-label={m.common_nav_label()}>
      <ul>
        <li>
          <button type="button" class={activePage === "dashboard" ? "active" : ""} onclick={() => { activePage = "dashboard"; }}>
            <span class="nav-left"><Activity size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_dashboard()}</span>
            <span class="nav-count">{loading || !config ? "…" : config.recentLogs.length}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "accounts" ? "active" : ""} onclick={() => { activePage = "accounts"; }}>
            <span class="nav-left"><Server size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_providers()}</span>
            <span class="nav-count">{config?.accounts.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "models" ? "active" : ""} onclick={() => { activePage = "models"; }}>
            <span class="nav-left"><Search size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_models()}</span>
            <span class="nav-count">{config?.discoveredModels.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "combos" ? "active" : ""} onclick={() => { activePage = "combos"; }}>
            <span class="nav-left"><Layers3 size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_combos()}</span>
            <span class="nav-count">{config?.combos.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "keys" ? "active" : ""} onclick={() => { activePage = "keys"; }}>
            <span class="nav-left"><KeyRound size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_router_keys()}</span>
            <span class="nav-count">{config?.keys.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "webfetch" ? "active" : ""} onclick={() => { activePage = "webfetch"; }}>
            <span class="nav-left"><Globe size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_webfetch()}</span>
            <span class="nav-count">{config?.firecrawlConfigured ? m.sidebar_webfetch_on() : m.sidebar_webfetch_off()}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "skills" ? "active" : ""} onclick={() => { activePage = "skills"; }}>
            <span class="nav-left"><BookOpen size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_skills()}</span>
            <span class="nav-count">1</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "setup" ? "active" : ""} onclick={() => { activePage = "setup"; }}>
            <span class="nav-left"><Wrench size={16} strokeWidth={1.5} aria-hidden="true" /> {m.sidebar_agent_setup()}</span>
            <span class="nav-count">7</span>
          </button>
        </li>
      </ul>
    </nav>

    <div class="rail-footer-group">
      <div class="lang-switch" role="group" aria-label={locale === "id" ? "Bahasa" : "Language"}>
        <button type="button" aria-pressed={locale === "en"} onclick={() => setLocale("en")}>EN</button>
        <span class="lang-switch-sep" aria-hidden="true">|</span>
        <button type="button" aria-pressed={locale === "id"} onclick={() => setLocale("id")}>ID</button>
      </div>
      <button type="button" class="button quiet rail-footer-btn" onclick={toggleTheme} title={m.common_theme_toggle_title()}>
        <Contrast class="rail-theme-icon" size={16} strokeWidth={1.5} aria-hidden="true" />
        <span class="rail-btn-label">{theme === "dark" ? m.common_theme_to_light() : m.common_theme_to_dark()}</span>
      </button>
      <button type="button" class="button quiet rail-footer-btn" onclick={handleLogout} title={m.common_logout()} aria-label={m.common_logout()}>
        <LogOut size={16} strokeWidth={1.5} aria-hidden="true" /><span class="rail-btn-label"> {m.common_logout()}</span>
      </button>
      <div class="rail-meta">
        <span class="rail-auth-label">
          <ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" /> {m.common_basic_auth()}
        </span>
        <span class="mono">/v1</span>
      </div>
    </div>
  </aside>

  <main class="content" id="content" tabindex="-1">
    {#if !config}
      <PageHeader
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
          <div class="skeleton-row" aria-hidden="true"><span class="skeleton skeleton-card"></span><span class="skeleton skeleton-card"></span><span class="skeleton skeleton-card"></span><span class="skeleton skeleton-card"></span></div>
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
        <Dashboard {config} {testResults} {livePulse} header={headerProps}
          onTokenSaverSaved={(settings) => { if (config) config.tokenSaver = settings; }} />
      {:else if activePage === "accounts"}
        <ProvidersPage
          {config}
          {testResults}
          header={headerProps}
          refreshingModels={refreshing}
          onRefreshModels={async () => { await reload(false, { refresh: true }); showNotice(m.providers_models_refreshed()); }}
          onTestResult={(accountId, result) => { testResults = { ...testResults, [accountId]: result }; }}
          onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }}
        />
      {:else if activePage === "models"}
        <ModelsPage
          {config}
          header={headerProps}
          refreshing={refreshing}
          onRefresh={async () => { await reload(false, { refresh: true }); showNotice(m.models_catalog_refreshed()); }}
          onCopyModel={copyModel}
        />
      {:else if activePage === "combos"}
        <CombosPage {config} {testResults} header={headerProps} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "keys"}
        <KeysPage {config} header={headerProps} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "webfetch"}
        <WebFetchPage {config} header={headerProps} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "skills"}
        <SkillsPage header={headerProps} onNotify={showNotice} />
      {:else if activePage === "setup"}
        <AgentSetupPage
          {config}
          header={headerProps}
          onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }}
          onNavigateSkills={() => { activePage = "skills"; }}
          onNotify={showNotice}
        />
      {/if}
    {/if}
  </main>
</div>

<CommandPalette
  open={cmdOpen}
  {config}
  onClose={() => { cmdOpen = false; }}
  onNavigate={(page) => { activePage = page; }}
  onCopyModel={copyModel}
/>
