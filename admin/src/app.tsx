import { useCallback, useEffect, useState } from "react";
import { Activity, ArrowRight, Copy, GitBranch, Globe, KeyRound, Layers3, Moon, Plus, RefreshCw, Search, Server, ShieldCheck, Sun } from "lucide-react";
import type { ReactNode } from "react";
import type { AdminConfig, Combo, CreatedRouterKey, ProviderAccount, RouterKey } from "../../src/admin/contracts";
import { clearFirecrawlKey, createKey, loadConfig, remove, resetAccountCooldown, saveAccount, saveAccountModels, saveCombo, saveFirecrawlKey, testAccount } from "./api";
import type { AccountTestResult } from "./api";
import { AccountEditor, ComboEditor, FirecrawlEditor, ProviderModelsEditor, KeyEditor, Modal, RevealKey, providerName } from "./editors";

type Resource = "accounts" | "combos" | "keys";
type Panel = { type: "account"; account?: ProviderAccount } | { type: "combo"; combo?: Combo } |
  { type: "account-models"; account: ProviderAccount } | { type: "key" } | { type: "issued"; value: CreatedRouterKey } | { type: "firecrawl" } |
  { type: "remove"; resource: Resource; id: string; name: string };

const credentialLabel = { encrypted: "Encrypted key", "worker-secret": "Worker secret", missing: "No key" } as const;
const dateFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

function message(error: unknown) { return error instanceof Error ? error.message : "Something went wrong. Try again."; }
function formatDate(value: number) { return dateFormat.format(value * 1000); }
function formatUsd(micros: number) {
  const usd = micros / 1_000_000;
  return usd > 0 && usd < 0.01 ? `$${usd.toFixed(5)}` : `$${usd.toFixed(2)}`;
}
function keyStatus(key: RouterKey) {
  if (key.revokedAt !== null) return "Revoked";
  return key.expiresAt !== null && key.expiresAt * 1000 <= Date.now() ? "Expired" : "Active";
}

function Empty({ children }: { children: ReactNode }) { return <p className="empty">{children}</p>; }

function Section({ id, title, description, add, onAdd, disabled, children }: {
  id: string; title: string; description: string; add: string; onAdd: () => void; disabled?: boolean; children: ReactNode;
}) {
  return <section className="workspace-section" id={id}>
    <div className="section-heading">
      <div><h2>{title}</h2><p>{description}</p></div>
      <button className="button primary" type="button" onClick={onAdd} disabled={disabled}><Plus size={17} aria-hidden="true" />{add}</button>
    </div>
    {children}
  </section>;
}

function RowButtons({ name, extra, onEdit, onDelete }: { name: string; extra?: ReactNode; onEdit: () => void; onDelete: () => void }) {
  return <div className="row-actions">
    {extra}
    <button type="button" className="button" aria-label={`Edit ${name}`} onClick={onEdit}>Edit</button>
    <button type="button" className="button quiet-danger" aria-label={`Delete ${name}`} onClick={onDelete}>Delete</button>
  </div>;
}

function Status({ active, warn, children }: { active: boolean; warn?: boolean; children: ReactNode }) {
  return <span className={`badge${active ? " active" : warn ? " warn" : ""}`}>{children}</span>;
}

function accountState(account: ProviderAccount) {
  if (!account.enabled) return { label: "Disabled", active: false, warn: false };
  if (account.credentialSource === "missing") return { label: "No key", active: false, warn: true };
  if (account.cooldownUntilMs && account.cooldownUntilMs > Date.now()) {
    const sec = Math.max(1, Math.ceil((account.cooldownUntilMs - Date.now()) / 1000));
    return { label: `Cooldown ${account.cooldownStatus ?? ""} (${sec}s)`.trim(), active: false, warn: true };
  }
  return { label: "Connected", active: true, warn: false };
}

function panelInfo(panel: Panel): [string, string] {
  switch (panel.type) {
    case "account": return panel.account ? ["Edit provider account", `Update ${panel.account.label} without revealing its key.`]
      : ["Add provider account", "Connect a supported provider with your own API key."];
    case "account-models": return ["Active models", `Choose which ${panel.account.label} models are listed and routable. Editable any time.`];
    case "combo": return [panel.combo ? "Edit model combo" : "Create model combo", "Set the alias and put its upstream targets in priority order."];
    case "key": return ["Create router key", "This key can call every enabled alias through /v1."];
    case "issued": return ["Save your router key", "Copy this key now and store it somewhere safe. It won’t be shown again."];
    case "firecrawl": return ["Configure Firecrawl", "Set your Firecrawl API key to enable /v1/webfetch and search=auto."];
    case "remove": return panel.resource === "keys" ? ["Revoke router key?", `Clients using ${panel.name} will immediately lose access to the gateway.`]
      : panel.resource === "accounts" ? ["Delete provider account?", `${panel.name} and its stored credential will be deleted. Remove it from any combos first.`]
      : ["Delete model combo?", `Clients will no longer be able to use ${panel.name} as a model alias.`];
  }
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
  const system = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  const rendered = readStoredScheme() ?? system;
  const target = rendered === "dark" ? "light" : "dark";
  if (target === system) {
    try { localStorage.removeItem("color-scheme"); } catch {}
    setColorSchemeMeta("light dark");
  } else {
    try { localStorage.setItem("color-scheme", target); } catch {}
    setColorSchemeMeta(target);
  }
}

export function App() {
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const [loadError, setLoadError] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AccountTestResult>>({});
  const [modelFilter, setModelFilter] = useState("");
  const [copiedModel, setCopiedModel] = useState("");

  const reload = useCallback(async (signal?: AbortSignal) => {
    setLoadError("");
    try { setConfig(await loadConfig(signal)); }
    catch (error) { if (!signal?.aborted) setLoadError(message(error)); }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key !== "color-scheme") return;
      const next = event.newValue === "light" || event.newValue === "dark" ? event.newValue : "light dark";
      setColorSchemeMeta(next);
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  function open(next: Panel) { setFormError(""); setPanel(next); }
  function close() { setPanel(null); }

  async function mutate<T>(request: () => Promise<T>, success: string, next?: (result: T) => Panel) {
    if (busy) return;
    setBusy(true);
    setFormError("");
    try {
      const result = await request();
      setNotice(success);
      setPanel(next?.(result) ?? null);
      await reload();
    } catch (error) { setFormError(message(error)); }
    finally { setBusy(false); }
  }

  async function runAccountTest(accountId: string) {
    if (testingId) return;
    setTestingId(accountId);
    try {
      const result = await testAccount(accountId);
      setTestResults((prev) => ({ ...prev, [accountId]: result }));
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [accountId]: { ok: false, status: 500, latencyMs: 0, modelCount: 0, error: message(error) },
      }));
    } finally {
      setTestingId(null);
    }
  }

  async function clearCooldown(accountId: string) {
    try {
      await resetAccountCooldown(accountId);
      setNotice("Account cooldown cleared.");
      await reload();
    } catch (error) {
      setLoadError(message(error));
    }
  }

  const accountLabels = new Map(config?.accounts.map(({ id, label }) => [id, label]));
  const [title, description] = panel ? panelInfo(panel) : ["", ""];
  const connectedCount = config?.accounts.filter((a) => accountState(a).active).length ?? 0;
  const cooldownCount = config?.accounts.filter((a) => a.cooldownUntilMs && a.cooldownUntilMs > Date.now()).length ?? 0;
  const successRate = config?.usageSummary.totalRequests
    ? Math.round((config.usageSummary.successRequests / config.usageSummary.totalRequests) * 100)
    : 100;
  const cacheHitRate = config?.usageSummary.promptTokens
    ? Math.round((config.usageSummary.cachedTokens / config.usageSummary.promptTokens) * 100)
    : 0;
  const filteredModels = (config?.discoveredModels ?? []).filter((id) =>
    !modelFilter.trim() || id.toLowerCase().includes(modelFilter.trim().toLowerCase()),
  );

  return <div className="shell">
    <a className="skip-link" href="#content">Skip to content</a>
    <aside className="rail">
      <header className="brand"><span className="brand-mark"><GitBranch size={23} aria-hidden="true" /></span><strong>Anyrouter</strong></header>
      <nav aria-label="Administration">
        <ul role="list">
          <li><a href="#accounts"><Server aria-hidden="true" size={18} /> Providers</a></li>
          <li><a href="#models"><Search aria-hidden="true" size={18} /> Models</a></li>
          <li><a href="#combos"><Layers3 aria-hidden="true" size={18} /> Model combos</a></li>
          <li><a href="#keys"><KeyRound aria-hidden="true" size={18} /> Router keys</a></li>
          <li><a href="#webfetch"><Globe aria-hidden="true" size={18} /> WebFetch</a></li>
          <li><a href="#logs"><Activity aria-hidden="true" size={18} /> Activity</a></li>
        </ul>
      </nav>
      <div className="rail-actions">
        <button type="button" className="theme-toggle" onClick={toggleColorScheme}>
          <span className="theme-option theme-to-dark">
            <Moon size={16} aria-hidden="true" />
            <span>Dark mode</span>
          </span>
          <span className="theme-option theme-to-light">
            <Sun size={16} aria-hidden="true" />
            <span>Light mode</span>
          </span>
        </button>
      </div>
      <div className="rail-footer"><ShieldCheck size={17} aria-hidden="true" /> Basic Auth</div>
    </aside>
    <main className="content">
      <header className="page-title">
        <div><h1 id="content" tabIndex={-1}>Routing console</h1>
          <p>Manage provider accounts, set fallback order, and issue keys for your clients.</p></div>
        <div className="routing-rail" aria-hidden="true">
          <span><span className="flow-dot" /> Request</span><ArrowRight size={16} />
          <span><GitBranch size={16} /> Combo</span><ArrowRight size={16} /><span><span className="flow-dot accent" /> Provider</span>
        </div>
      </header>
      <p role="status" className={notice ? "notice visible-notice" : "visually-hidden"}>{notice}</p>
      {loadError && <div className="error-panel"><p role="alert">{loadError}</p>
        <button className="button" type="button" onClick={() => void reload()}>Reload configuration</button></div>}
      {!config && !loadError && <div className="loading"><label htmlFor="configuration-progress">Loading configuration</label><progress id="configuration-progress" /></div>}
      {config && <>
        <section className="stats-grid" aria-label="Gateway status">
          <div className="stat-card">
            <span className="stat-label">Providers online</span>
            <strong className="stat-value">{connectedCount} / {config.accounts.length}</strong>
            <span className="hint">{cooldownCount ? `${cooldownCount} cooling down` : "All active ready"}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Auto models</span>
            <strong className="stat-value">{config.discoveredModels.length}</strong>
            <span className="hint">Prefixed &lt;provider&gt;/&lt;model&gt;</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Requests</span>
            <strong className="stat-value">{config.usageSummary.totalRequests}</strong>
            <span className="hint">{successRate}% ok · {config.usageSummary.avgLatencyMs}ms avg</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Est. spend &amp; cache</span>
            <strong className="stat-value">{formatUsd(config.usageSummary.totalCostUsdMicros)}</strong>
            <span className="hint">{config.usageSummary.cachedTokens.toLocaleString()} cached ({cacheHitRate}%)</span>
            <button type="button" className="button refresh-btn" onClick={() => void reload()}>
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          </div>
        </section>
        <Section id="accounts" title="Provider accounts" description="Connect your provider API keys or tokens." add="Add account" onAdd={() => open({ type: "account" })}>
          {config.accounts.length ? <ul className="rows" role="list">{config.accounts.map((account) => {
            const state = accountState(account);
            const probe = testResults[account.id];
            const isCooling = Boolean(account.cooldownUntilMs && account.cooldownUntilMs > Date.now());
            return <li key={account.id} className="row">
              <div className="row-content"><h3>{account.label}</h3>
                <p>{providerName[account.provider as keyof typeof providerName] ?? account.provider} <span className="meta-divider" /> {credentialLabel[account.credentialSource]}
                  {probe && <> <span className="meta-divider" /> {probe.ok ? `OK · ${probe.latencyMs}ms · ${probe.modelCount} models` : `Error: ${probe.error ?? `HTTP ${probe.status}`}`}</>}
                </p></div>
              <Status active={state.active} warn={state.warn}>{state.label}</Status>
              <RowButtons name={account.label}
                extra={<>
                  <button type="button" className="button" disabled={testingId === account.id} onClick={() => void runAccountTest(account.id)}>
                    {testingId === account.id ? "Testing…" : "Test"}
                  </button>
                  <button type="button" className="button" onClick={() => open({ type: "account-models", account })}>Models</button>
                  {isCooling && <button type="button" className="button" onClick={() => void clearCooldown(account.id)}>Reset</button>}
                </>}
                onEdit={() => open({ type: "account", account })}
                onDelete={() => open({ type: "remove", resource: "accounts", id: account.id, name: account.label })} />
            </li>;
          })}</ul> : <Empty>Add a provider account before creating your first model combo.</Empty>}
        </Section>
        <section className="workspace-section" id="models">
          <div className="section-heading">
            <div><h2>Discovered models</h2><p>Call any model directly with its provider prefix (cached 5m).</p></div>
            <input type="search" className="model-search" placeholder="Filter models (e.g. freepi/, :free)…"
              value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} aria-label="Filter discovered models" />
          </div>
          {filteredModels.length ? <ul className="rows model-list" role="list">
            {filteredModels.slice(0, 30).map((modelId) => <li key={modelId} className="row model-row">
              <div className="row-content"><code>{modelId}</code></div>
              <div className="row-actions">
                <button type="button" className="button" onClick={() => {
                  void navigator.clipboard?.writeText(modelId).then(() => setCopiedModel(modelId)).catch(() => {});
                }}><Copy size={14} aria-hidden="true" /> {copiedModel === modelId ? "Copied" : "Copy"}</button>
              </div>
            </li>)}
          </ul> : <Empty>{config.discoveredModels.length ? "No models match your filter." : "Connect an enabled provider to auto-discover models."}</Empty>}
          {filteredModels.length > 30 && <p className="hint model-more">Showing 30 of {filteredModels.length} matching models. Narrow your filter to see others.</p>}
        </section>
        <Section id="combos" title="Model combos" description="One model alias can try multiple upstream targets in order." add="Create combo"
          onAdd={() => open({ type: "combo" })} disabled={!config.accounts.length}>
          {config.combos.length ? <ul className="rows" role="list">{config.combos.map((combo) => <li key={combo.id} className="row combo-row">
            <div className="row-content"><h3><code>{combo.id}</code></h3>
              {combo.routes.length ? <ol className="route-summary" role="list">{combo.routes.map((target, index) => <li key={index}>
                <span className="priority">{index + 1}</span><span>{accountLabels.get(target.accountId) ?? "Unknown account"} <span className="meta-divider" /> <code>{target.upstreamModel}</code></span>
              </li>)}</ol> : <p>No upstream targets</p>}
            </div>
            <Status active={combo.enabled}>{combo.enabled ? "Enabled" : "Disabled"}</Status>
            <RowButtons name={combo.id} onEdit={() => open({ type: "combo", combo })}
              onDelete={() => open({ type: "remove", resource: "combos", id: combo.id, name: combo.id })} />
          </li>)}</ul> : <Empty>{config.accounts.length ? "Create a combo to give clients a stable model alias." : "Add a provider account to unlock model combos."}</Empty>}
        </Section>
        <Section id="keys" title="Router keys" description="Issue Bearer keys for clients calling the OpenAI-compatible API." add="Create key" onAdd={() => open({ type: "key" })}>
          {config.keys.length ? <ul className="rows" role="list">{config.keys.map((key) => {
            const status = keyStatus(key);
            return <li key={key.id} className="row">
              <div className="row-content"><h3>{key.label}</h3><p>Created {formatDate(key.createdAt)} <span className="meta-divider" /> {key.expiresAt ? `Expires ${formatDate(key.expiresAt)}` : "No expiration"}</p></div>
              <Status active={status === "Active"}>{status}</Status>
              <div className="row-actions">{status !== "Revoked" && <button className="button quiet-danger" type="button" aria-label={`Revoke ${key.label}`}
                onClick={() => open({ type: "remove", resource: "keys", id: key.id, name: key.label })}>Revoke</button>}</div>
            </li>;
          })}</ul> : <Empty>Create a router key, then supply it as the API key in your client.</Empty>}
        </Section>
        <Section id="webfetch" title="WebFetch &amp; Search" description="Scrape and search public web pages via Firecrawl (/v1/webfetch and search=auto)."
          add={config.firecrawlConfigured ? "Update key" : "Configure key"} onAdd={() => open({ type: "firecrawl" })}>
          <ul className="rows" role="list">
            <li className="row">
              <div className="row-content">
                <h3>Firecrawl API</h3>
                <p>{config.firecrawlConfigured ? "Encrypted key stored in D1 (or Worker secret)." : "Add a Firecrawl API key to enable web_fetch and web_search."}</p>
              </div>
              <Status active={config.firecrawlConfigured}>{config.firecrawlConfigured ? "Configured" : "Not configured"}</Status>
              <div className="row-actions">
                <button type="button" className="button" onClick={() => open({ type: "firecrawl" })}>
                  {config.firecrawlConfigured ? "Edit" : "Set key"}
                </button>
              </div>
            </li>
          </ul>
        </Section>
        <section className="workspace-section" id="logs">
          <div className="section-heading">
            <div><h2>Recent activity</h2><p>Latest chat completion requests routed through the gateway.</p></div>
          </div>
          {config.recentLogs.length ? <ul className="rows" role="list">
            {config.recentLogs.map((entry) => <li key={entry.requestId} className="row">
              <div className="row-content">
                <h3><code>{entry.requestedModel}</code></h3>
                <p>{entry.provider ?? "—"} <span className="meta-divider" /> {entry.latencyMs}ms
                  {(entry.promptTokens !== null || entry.completionTokens !== null) && <> <span className="meta-divider" /> {(entry.promptTokens ?? 0) + (entry.completionTokens ?? 0)} tok</>}
                  {entry.cachedTokens ? <> <span className="meta-divider" /> {entry.cachedTokens} cached</> : null}
                  {entry.costUsdMicros !== null && <> <span className="meta-divider" /> {formatUsd(entry.costUsdMicros)}</>}
                  {entry.errorCode && <> <span className="meta-divider" /> {entry.errorCode}</>}
                </p>
              </div>
              <Status active={entry.httpStatus >= 200 && entry.httpStatus < 300} warn={entry.httpStatus >= 400}>HTTP {entry.httpStatus}</Status>
            </li>)}
          </ul> : <Empty>No chat requests logged yet.</Empty>}
        </section>
      </>}
      <footer className="page-footer">OpenAI-compatible API <code>{window.location.origin}/v1</code></footer>
    </main>
    {panel && <Modal title={title} description={description} busy={busy} onClose={close}>
      {formError && <p className="form-error" role="alert">{formError}</p>}
      {panel.type === "account" && <AccountEditor account={panel.account} busy={busy} onClose={close} providers={config?.providers}
        onFreePiComplete={() => { setNotice("FreePi account connected via GitHub."); setPanel(null); void reload(); }}
        onSave={(body) => void mutate(() => saveAccount(panel.account?.id, body), "Provider account saved.")} />}
      {panel.type === "account-models" && <ProviderModelsEditor account={panel.account} busy={busy} onClose={close}
        onSave={(models) => void mutate(() => saveAccountModels(panel.account.id, models), "Model selection saved.")} />}
      {panel.type === "combo" && <ComboEditor combo={panel.combo} accounts={config?.accounts ?? []} busy={busy} onClose={close}
        onSave={(body) => void mutate(() => saveCombo(panel.combo?.id, body), "Model combo saved.")} />}
      {panel.type === "key" && <KeyEditor busy={busy} onClose={close}
        onSave={(body) => void mutate(() => createKey(body), "Router key created.", (value) => ({ type: "issued", value }))} />}
      {panel.type === "issued" && <RevealKey secret={panel.value.secret} onClose={close} />}
      {panel.type === "firecrawl" && <FirecrawlEditor configured={Boolean(config?.firecrawlConfigured)} busy={busy} onClose={close}
        onSave={(body) => void mutate(() => saveFirecrawlKey((body as { apiKey: string }).apiKey), "Firecrawl API key saved.")}
        onClear={() => void mutate(() => clearFirecrawlKey(), "Firecrawl API key removed.")} />}
      {panel.type === "remove" && <div className="form-actions confirm-actions">
        <button type="button" className="button" data-dialog-focus disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void mutate(() => remove(panel.resource, panel.id),
          panel.resource === "keys" ? "Router key revoked." : "Deleted.")}>
          {busy ? "Saving…" : panel.resource === "keys" ? "Revoke key" : "Delete"}
        </button>
      </div>}
    </Modal>}
  </div>;
}
