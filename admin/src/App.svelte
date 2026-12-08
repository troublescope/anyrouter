<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    Activity,
    BookOpen,
    GitBranch,
    Globe,
    KeyRound,
    Layers3,
    LogOut,
    Moon,
    RefreshCw,
    Search,
    Server,
    ShieldCheck,
    Sun,
    Wrench,
  } from "lucide-svelte";
  import type { AdminConfig } from "../../src/admin/contracts";
  import { loadConfig, type AccountTestResult } from "./api";
  import { clearAdminCache, hydrateConfigFromCache, readAdminCache, writeAdminCache } from "./cache";
  import AgentSetupPage from "./AgentSetupPage.svelte";
  import CommandPalette, { type PageId } from "./CommandPalette.svelte";
  import CombosPage from "./CombosPage.svelte";
  import Dashboard from "./Dashboard.svelte";
  import KeysPage from "./KeysPage.svelte";
  import ModelsPage from "./ModelsPage.svelte";
  import ProvidersPage from "./ProvidersPage.svelte";
  import SkillsPage from "./SkillsPage.svelte";
  import WebFetchPage from "./WebFetchPage.svelte";

  const initialCache = readAdminCache();
  let config = $state<AdminConfig | null>(initialCache ? hydrateConfigFromCache(initialCache) : null);
  let loadError = $state("");
  let notice = $state("");
  let activePage = $state<PageId>("dashboard");
  let cmdOpen = $state(false);
  let liveEnabled = $state(true);
  let livePulse = $state(false);
  let refreshing = $state(false);
  let testResults = $state<Record<string, AccountTestResult>>({});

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
      loadError = error instanceof Error ? error.message : "Failed to load configuration.";
    } finally {
      refreshing = false;
    }
  }

  function handleLogout() {
    clearAdminCache();
    liveEnabled = false;
    config = null;
    loadError = "Local cache cleared. Reload page to sign in again.";
  }

  function setColorSchemeMeta(value: string) {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) meta.content = value;
  }

  function readStoredScheme(): "light" | "dark" | null {
    try {
      const value = localStorage.getItem("color-scheme");
      return value === "light" || value === "dark" ? value : null;
    } catch {
      return null;
    }
  }

  function toggleColorScheme() {
    const current = readStoredScheme() ?? "dark";
    const target = current === "dark" ? "light" : "dark";
    try { localStorage.setItem("color-scheme", target); } catch {}
    setColorSchemeMeta(target);
  }

  function handleKeyDown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      cmdOpen = !cmdOpen;
    }
  }

  function copyModel(modelId: string) {
    void navigator.clipboard?.writeText(modelId).then(() => {
      showNotice(`Copied ${modelId}`);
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
    void reload();
    window.addEventListener("keydown", handleKeyDown);
  });

  onDestroy(() => {
    window.removeEventListener("keydown", handleKeyDown);
    clearInterval(pollTimer);
    clearTimeout(pulseTimer);
    clearTimeout(noticeTimer);
  });

  const pageTitles: Record<PageId, [string, string]> = {
    dashboard: ["Control room", "Live routing topology, telemetry sparklines, and request stream"],
    accounts: ["Provider accounts", "Manage upstream credentials, test latency, and reset cooldowns"],
    models: ["Discovered models", "Auto-discovered provider models cached for 5 minutes"],
    combos: ["Model combos", "Configure fallback aliases and upstream route priority"],
    keys: ["Router keys", "Issue and revoke Bearer keys for /v1 clients"],
    webfetch: ["WebFetch & Search", "Firecrawl API configuration for /v1/webfetch"],
    skills: ["Skills", "Install or share AnyRouter agent skills"],
    setup: ["Agent setup", "Configure coding tools to route through AnyRouter"],
  };
</script>

<div class="shell">
  <a class="skip-link" href="#content">Skip to content</a>

  <aside class="rail">
    <div class="rail-top">
      <div class="brand">
        <span class="brand-mark"><GitBranch size={16} strokeWidth={1.5} aria-hidden="true" /></span>
        <span>Anyrouter</span>
      </div>
      <span class="brand-tag">v1</span>
    </div>

    <button type="button" class="cmd-trigger" onclick={() => { cmdOpen = true; }}>
      <span class="cmd-trigger-left">
        <Search size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>Jump or search</span>
      </span>
      <span class="keycap">Ctrl K</span>
    </button>

    <nav aria-label="Control room navigation">
      <ul>
        <li>
          <button type="button" class={activePage === "dashboard" ? "active" : ""} onclick={() => { activePage = "dashboard"; }}>
            <span class="nav-left"><Activity size={16} strokeWidth={1.5} aria-hidden="true" /> Dashboard</span>
            <span class="nav-count">{config?.recentLogs.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "accounts" ? "active" : ""} onclick={() => { activePage = "accounts"; }}>
            <span class="nav-left"><Server size={16} strokeWidth={1.5} aria-hidden="true" /> Providers</span>
            <span class="nav-count">{config?.accounts.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "models" ? "active" : ""} onclick={() => { activePage = "models"; }}>
            <span class="nav-left"><Search size={16} strokeWidth={1.5} aria-hidden="true" /> Models</span>
            <span class="nav-count">{config?.discoveredModels.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "combos" ? "active" : ""} onclick={() => { activePage = "combos"; }}>
            <span class="nav-left"><Layers3 size={16} strokeWidth={1.5} aria-hidden="true" /> Combos</span>
            <span class="nav-count">{config?.combos.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "keys" ? "active" : ""} onclick={() => { activePage = "keys"; }}>
            <span class="nav-left"><KeyRound size={16} strokeWidth={1.5} aria-hidden="true" /> Router keys</span>
            <span class="nav-count">{config?.keys.length ?? 0}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "webfetch" ? "active" : ""} onclick={() => { activePage = "webfetch"; }}>
            <span class="nav-left"><Globe size={16} strokeWidth={1.5} aria-hidden="true" /> WebFetch</span>
            <span class="nav-count">{config?.firecrawlConfigured ? "On" : "Off"}</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "skills" ? "active" : ""} onclick={() => { activePage = "skills"; }}>
            <span class="nav-left"><BookOpen size={16} strokeWidth={1.5} aria-hidden="true" /> Skills</span>
            <span class="nav-count">1</span>
          </button>
        </li>
        <li>
          <button type="button" class={activePage === "setup" ? "active" : ""} onclick={() => { activePage = "setup"; }}>
            <span class="nav-left"><Wrench size={16} strokeWidth={1.5} aria-hidden="true" /> Agent setup</span>
            <span class="nav-count">7</span>
          </button>
        </li>
      </ul>
    </nav>

    <div class="rail-footer-group">
      <button type="button" class="button quiet rail-theme-btn" onclick={toggleColorScheme}>
        <span class="theme-to-light"><Sun size={16} strokeWidth={1.5} aria-hidden="true" /> Light mode</span>
        <span class="theme-to-dark"><Moon size={16} strokeWidth={1.5} aria-hidden="true" /> Dark mode</span>
      </button>
      <button type="button" class="button quiet rail-theme-btn" onclick={handleLogout}>
        <LogOut size={16} strokeWidth={1.5} aria-hidden="true" /> Clear cache / Logout
      </button>
      <div class="rail-meta">
        <span class="rail-auth-label">
          <ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" /> Basic Auth
        </span>
        <span class="mono">/v1</span>
      </div>
    </div>
  </aside>

  <main class="content" id="content" tabindex="-1">
    <header class="topbar">
      <div>
        <h1>{pageTitles[activePage][0]}</h1>
        <div class="topbar-sub">
          <span>{pageTitles[activePage][1]}</span>
        </div>
      </div>
      <div class="topbar-actions">
        <button type="button" class="live-pill" onclick={() => { liveEnabled = !liveEnabled; }}>
          <span class={`status-dot ${liveEnabled ? "ok" : ""}`}></span>
          <span>{liveEnabled ? "Live 5s" : "Paused"}</span>
        </button>
        <button type="button" class="button" disabled={refreshing} onclick={() => void reload()}>
          <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
          <span>{refreshing ? "Syncing…" : "Refresh"}</span>
        </button>
      </div>
    </header>

    {#if notice}
      <p role="status" class="notice visible-notice">{notice}</p>
    {/if}

    {#if loadError}
      <div class="error-panel">
        <p role="alert">{loadError}</p>
        <button type="button" class="button" onclick={() => void reload()}>Retry</button>
      </div>
    {/if}

    {#if !config && !loadError}
      <div class="loading">Loading control room configuration…</div>
    {:else if config}
      {#if activePage === "dashboard"}
        <Dashboard {config} {testResults} {livePulse} />
      {:else if activePage === "accounts"}
        <ProvidersPage
          {config}
          {testResults}
          refreshingModels={refreshing}
          onRefreshModels={async () => { await reload(false, { refresh: true }); showNotice("Provider model catalogs refreshed."); }}
          onTestResult={(accountId, result) => { testResults = { ...testResults, [accountId]: result }; }}
          onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }}
        />
      {:else if activePage === "models"}
        <ModelsPage
          {config}
          {refreshing}
          onRefresh={async () => { await reload(false, { refresh: true }); showNotice("Model catalog refreshed from upstream."); }}
          onCopyModel={copyModel}
        />
      {:else if activePage === "combos"}
        <CombosPage {config} {testResults} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "keys"}
        <KeysPage {config} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "webfetch"}
        <WebFetchPage {config} onReload={async (msg) => { await reload(); if (msg) showNotice(msg); }} />
      {:else if activePage === "skills"}
        <SkillsPage onNotify={showNotice} />
      {:else if activePage === "setup"}
        <AgentSetupPage
          {config}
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
