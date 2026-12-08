import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ArrowDown, ArrowUp, Copy, Plus, X } from "lucide-react";
import type { Combo, ComboTarget, ProviderAccount } from "../../src/admin/contracts";
import { fetchAccountModels, pollAntigravityAuth, pollFreePiAuth, startFreePiAuth } from "./api";
import type { ProviderModelSelection } from "./api";
import type { FreePiDeviceSession } from "./api";

export const providerName = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  agentrouter: "AgentRouter",
  opencode: "OpenCode Zen",
  freepi: "FreePi",
  fortytwo: "Fortytwo",
  megaseek: "MegaSeek",
  nvidia: "NVIDIA Build",
  numes: "Numes",
  antigravity: "Antigravity",
} as const;
type EditorProps = { busy: boolean; onClose: () => void; onSave: (body: object) => void };

export function Modal({ title, description, busy, onClose, children }: {
  title: string; description: string; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = modal.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  useLayoutEffect(() => {
    modal.current?.querySelector<HTMLElement>("[data-dialog-focus]")?.focus({ preventScroll: true });
  }, [title]);
  return <dialog ref={modal} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}
    onClose={onClose} onCancel={(event) => { if (busy) event.preventDefault(); }}>
    <div className="modal-heading">
      <h1 id={`${id}-title`}>{title}</h1>
      <button className="button icon-button" type="button" disabled={busy} onClick={() => modal.current?.close()} aria-label="Close dialog">
        <X size={18} aria-hidden="true" />
      </button>
    </div>
    <p className="muted dialog-description" id={`${id}-description`}>{description}</p>
    {children}
  </dialog>;
}

function text(data: FormData, field: string) { return String(data.get(field) ?? "").trim(); }

function submitForm(event: FormEvent<HTMLFormElement>, action: (data: FormData) => void) {
  event.preventDefault();
  action(new FormData(event.currentTarget));
}

function FormFooter({ busy, onClose, button }: { busy: boolean; onClose: () => void; button: string }) {
  return <div className="form-actions">
    <button className="button" type="button" disabled={busy} onClick={onClose}>Cancel</button>
    <button className="button primary" type="submit" disabled={busy}>{busy ? "Saving…" : button}</button>
  </div>;
}

export function AccountEditor({ account, busy, onClose, onSave, onFreePiComplete, providers }: EditorProps & {
  account?: ProviderAccount; onFreePiComplete: () => void; providers?: string[];
}) {
  const id = useId();
  const [provider, setProvider] = useState(account?.provider ?? "openai");
  const [label, setLabel] = useState(account?.label ?? "");
  const [enabled, setEnabled] = useState(account?.enabled ?? true);
  const [device, setDevice] = useState<FreePiDeviceSession | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [agCode, setAgCode] = useState("");
  const [agBusy, setAgBusy] = useState(false);

  async function beginAntigravityLogin() {
    window.open("/admin/api/antigravity/login", "_blank", "noopener,noreferrer");
  }

  async function submitAntigravityCode(event: FormEvent) {
    event.preventDefault();
    const code = agCode.trim();
    if (!code) return;
    setAgBusy(true);
    setAuthError("");
    try {
      await pollAntigravityAuth({
        code,
        ...(account ? { accountId: account.id } : {}),
        label: label.trim() || "Antigravity",
        enabled,
      });
      onFreePiComplete();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Antigravity login failed.");
    } finally {
      setAgBusy(false);
    }
  }

  useEffect(() => {
    if (!device) return;
    const controller = new AbortController();
    let delayMs = device.interval * 1000;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + device.expiresIn * 1000;

    async function poll() {
      if (controller.signal.aborted) return;
      if (Date.now() >= deadline) {
        setDevice(null);
        setAuthError("GitHub login timed out. Start again.");
        return;
      }
      try {
        const result = await pollFreePiAuth({
          sessionId: device!.sessionId,
          ...(device!.pollSecret ? { pollSecret: device!.pollSecret } : {}),
          ...(account ? { accountId: account.id } : {}),
          label: label.trim() || "FreePi",
          enabled,
        }, controller.signal);
        if (controller.signal.aborted) return;
        if (result.status === "complete") {
          setDevice(null);
          onFreePiComplete();
          return;
        }
        if (result.status === "slow_down") {
          delayMs = result.interval ? Math.max(delayMs, result.interval * 1000) : delayMs + 5000;
        }
        timer = setTimeout(() => void poll(), delayMs);
      } catch (error) {
        if (controller.signal.aborted) return;
        setDevice(null);
        setAuthError(error instanceof Error ? error.message : "FreePi login failed.");
      }
    }

    timer = setTimeout(() => void poll(), delayMs);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [device, account, label, enabled, onFreePiComplete]);

  async function beginFreePiLogin() {
    setAuthError("");
    setCopiedCode(false);
    setAuthBusy(true);
    try {
      setDevice(await startFreePiAuth());
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not start FreePi login.");
    } finally {
      setAuthBusy(false);
    }
  }

  return <form className="editor" aria-label="Provider account" method="post" action="/admin/api/accounts"
    onSubmit={(event) => submitForm(event, (data) => {
      const apiKey = text(data, "apiKey");
      onSave({ label: text(data, "label"), enabled: data.has("enabled"),
        ...(account ? (apiKey ? { apiKey } : {}) : { provider: text(data, "provider"), apiKey }) });
    })}>
    <div className="field">
      <label htmlFor={`${id}-label`}>Account name</label>
      <input id={`${id}-label`} name="label" value={label} onChange={(event) => setLabel(event.target.value)}
        placeholder={provider === "freepi" ? "Example: FreePi main" : "Example: OpenAI production"} required maxLength={100} data-dialog-focus />
    </div>
    {!account && <fieldset className="choice-group">
      <legend>Provider</legend>
      {[...new Set([...(providers ?? []), ...Object.keys(providerName), provider])].map((value) => <div className="choice" key={value}>
        <input id={`${id}-${value}`} type="radio" name="provider" value={value} required
          checked={provider === value} onChange={() => { setProvider(value as ProviderAccount["provider"]); setDevice(null); setAuthError(""); }} />
        <label htmlFor={`${id}-${value}`}>{providerName[value as keyof typeof providerName] ?? value}</label>
      </div>)}
    </fieldset>}
    {provider === "freepi" && <div className="device-auth-box">
      <div className="device-auth-header">
        <div>
          <strong>Sign in with GitHub</strong>
          <p className="hint">Authorize FreePi directly via GitHub Device Code and save the token automatically.</p>
        </div>
        {!device ? <button type="button" className="button primary" disabled={busy || authBusy} onClick={() => void beginFreePiLogin()}>
          {authBusy ? "Starting…" : "Login with GitHub"}
        </button> : <button type="button" className="button" onClick={() => setDevice(null)}>Cancel</button>}
      </div>
      {authError && <p className="form-error" role="alert">{authError}</p>}
      {device && <div className="device-auth-steps">
        <p className="hint">1. Open <a href={device.verificationUri} target="_blank" rel="noopener noreferrer">{device.verificationUri}</a></p>
        <div className="device-code-row">
          <span>2. Enter code: <code>{device.userCode}</code></span>
          <button type="button" className="button" onClick={() => {
            void navigator.clipboard?.writeText(device.userCode).then(() => setCopiedCode(true)).catch(() => {});
          }}>{copiedCode ? "Copied" : "Copy code"}</button>
        </div>
        <p className="hint" role="status">Waiting for GitHub authorization…</p>
      </div>}
    </div>}
    {provider === "antigravity" && <div className="device-auth-box">
      <div className="device-auth-header">
        <div>
          <strong>Sign in with Google (Antigravity)</strong>
          <p className="hint">Opens Google sign-in in a new tab. After approving, copy the <code>code</code> from the redirect URL (http://localhost:51121/callback?code=…) and paste it below — the page itself will fail to load, that is expected.</p>
        </div>
        <button type="button" className="button primary" disabled={busy || agBusy} onClick={() => void beginAntigravityLogin()}>Login with Google</button>
      </div>
      {authError && <p className="form-error" role="alert">{authError}</p>}
      <form onSubmit={(event) => void submitAntigravityCode(event)}>
        <div className="field">
          <label htmlFor={`${id}-ag-code`}>Authorization code</label>
          <input id={`${id}-ag-code`} name="agCode" value={agCode} onChange={(event) => setAgCode(event.target.value)}
            placeholder="Paste the code=… value from the redirect URL" autoComplete="off" spellCheck={false} />
        </div>
        <button type="submit" className="button primary" disabled={busy || agBusy || !agCode.trim()}>{agBusy ? "Exchanging…" : "Exchange & save"}</button>
      </form>
    </div>}
    {authError && provider !== "antigravity" && <p className="form-error" role="alert">{authError}</p>}
    <div className="field">
      <label htmlFor={`${id}-key`}>{account ? "Replacement API key (optional)" : provider === "freepi" ? "Or paste FreePi JWT manually" : provider === "antigravity" ? "Or paste Antigravity credential JSON" : "Provider API key"}</label>
      <p id={`${id}-key-help`} className="hint">{account ? "Leave blank to keep the current key. Stored keys are never shown." : "Encrypted before storage. You won’t be able to view it here again."}</p>
      <input id={`${id}-key`} name="apiKey" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none"
        maxLength={4096} required={!account && provider !== "freepi" && provider !== "antigravity"} aria-describedby={`${id}-key-help`} />
    </div>
    <div className="choice">
      <input id={`${id}-enabled`} type="checkbox" name="enabled" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
      <label htmlFor={`${id}-enabled`}>Enable this account</label>
    </div>
    <FormFooter busy={busy} onClose={onClose} button={account ? "Save account" : "Add account"} />
  </form>;
}

type DraftRoute = ComboTarget & { rowId: number };

export function ProviderModelsEditor({ account, busy, onClose, onSave }: Omit<EditorProps, "onSave"> & { account: ProviderAccount; onSave: (models: { id: string; enabled: boolean }[]) => void }) {
  const id = useId();
  const [entries, setEntries] = useState<ProviderModelSelection[]>([]);
  const [configured, setConfigured] = useState(false);
  const [catalogOk, setCatalogOk] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [customId, setCustomId] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetchAccountModels(account.id, controller.signal)
      .then((result) => {
        setEntries(result.models);
        setConfigured(result.configured);
        setCatalogOk(result.catalogOk);
      })
      .catch((err) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load models."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [account.id]);

  const visible = entries.filter((e) => !search || e.id.toLowerCase().includes(search.toLowerCase()));
  const activeCount = entries.filter((e) => e.enabled).length;

  function toggle(modelId: string, enabled: boolean) {
    setEntries((prev) => prev.map((e) => e.id === modelId ? { ...e, enabled } : e));
  }
  function setAll(enabled: boolean) {
    setEntries((prev) => prev.map((e) => ({ ...e, enabled })));
  }
  function addCustom() {
    const modelId = customId.trim();
    if (!modelId || entries.some((e) => e.id === modelId)) return;
    setEntries((prev) => [...prev, { id: modelId, enabled: true, custom: true }]);
    setCustomId("");
  }

  return <form className="editor" aria-label="Provider models" method="post"
    onSubmit={(event) => submitForm(event, () => onSave(entries.map(({ id: modelId, enabled }) => ({ id: modelId, enabled }))))}>
    <p className="hint" role="status">
      {loading ? "Loading catalog…" : configured
        ? `${activeCount} of ${entries.length} models active. Only active models are listed and routable for this account. Combos referencing this account keep their own routes.`
        : "No selection saved yet: every catalog model is active. Uncheck models and save to restrict this account."}
      {!catalogOk && !loading ? " Catalog could not be fetched (check the account key); only saved models are shown." : ""}
    </p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="field">
      <label htmlFor={`${id}-search`}>Filter models</label>
      <input id={`${id}-search`} name="search" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Type to filter…" />
    </div>
    <div className="choice-row">
      <button type="button" className="button" onClick={() => setAll(true)}>Enable all</button>
      <button type="button" className="button" onClick={() => setAll(false)}>Disable all</button>
      <span className="hint">{activeCount} active</span>
    </div>
    <div className="model-pick-list" role="list">
      {loading ? <p className="hint">Loading…</p> : visible.length ? visible.map((entry) => (
        <label className="choice" key={entry.id} role="listitem">
          <input type="checkbox" checked={entry.enabled} onChange={(event) => toggle(entry.id, event.target.checked)} />
          <code>{entry.id}</code>{entry.custom ? <span className="hint">(custom)</span> : null}
        </label>
      )) : <p className="hint">No models match.</p>}
    </div>
    <div className="field">
      <label htmlFor={`${id}-custom`}>Add model manually</label>
      <div className="choice-row">
        <input id={`${id}-custom`} name="custom" value={customId} onChange={(event) => setCustomId(event.target.value)} placeholder="Upstream model id, e.g. gemini-3.1-flash-image" />
        <button type="button" className="button" disabled={!customId.trim()} onClick={addCustom}>Add</button>
      </div>
    </div>
    <FormFooter busy={busy} onClose={onClose} button="Save model selection" />
  </form>;
}

export function ComboEditor({ combo, accounts, busy, onClose, onSave }: EditorProps & { combo?: Combo; accounts: ProviderAccount[] }) {
  const id = useId();
  const [routes, setRoutes] = useState<DraftRoute[]>(() => (combo?.routes.length ? combo.routes : [
    { accountId: accounts[0]?.id ?? "", upstreamModel: "" },
  ]).map((route, rowId) => ({ ...route, rowId })));
  const nextId = useRef(routes.length);
  const restoreFocus = useRef<HTMLButtonElement>(null);
  const [announcement, announce] = useState("");
  useLayoutEffect(() => {
    restoreFocus.current?.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [routes]);

  function move(index: number, delta: number, button: HTMLButtonElement) {
    const destination = index + delta;
    const target = routes[index];
    if (!target || destination < 0 || destination >= routes.length || busy) return;
    const next = [...routes];
    next.splice(index, 1);
    next.splice(destination, 0, target);
    restoreFocus.current = button;
    setRoutes(next);
    announce(`Moved ${target.upstreamModel.trim() || `target ${index + 1}`} to priority ${destination + 1}.`);
  }

  function change(rowId: number, value: Partial<ComboTarget>) {
    setRoutes((previous) => previous.map((route) => route.rowId === rowId ? { ...route, ...value } : route));
  }

  return <form className="editor" aria-label="Model combo" method="post" action="/admin/api/combos"
    onSubmit={(event) => submitForm(event, (data) => onSave({
      ...(combo ? {} : { id: text(data, "id") }), enabled: data.has("enabled"),
      routes: routes.map(({ accountId, upstreamModel }) => ({ accountId, upstreamModel: upstreamModel.trim() })),
    }))}>
    <div className="field">
      <label htmlFor={`${id}-alias`}>Model alias</label>
      <p className="hint" id={`${id}-alias-help`}>Clients use this value as <code>model</code>. {combo ? "The alias can’t be changed." : "Use letters, numbers, dashes, underscores, dots, or slashes."}</p>
      <input id={`${id}-alias`} name="id" required maxLength={200} defaultValue={combo?.id} readOnly={!!combo}
        placeholder="Example: router-default" autoCapitalize="none" spellCheck={false} aria-describedby={`${id}-alias-help`} data-dialog-focus={!combo ? "" : undefined} />
    </div>
    <fieldset className="route-editor">
      <legend>Fallback order</legend>
      <p className="hint">The router tries the first target, then the rest in order.</p>
      <ol className="route-drafts" role="list">
        {routes.map(({ rowId, accountId, upstreamModel }, index) => <li key={rowId} className="draft">
          <div className="draft-top">
            <strong>{index + 1}. {index === 0 ? "Primary" : "Fallback"}</strong>
            <div className="draft-actions">
              <button className="button icon-button" type="button" aria-disabled={index === 0 || busy}
                aria-label={`Move target ${index + 1} up`} onClick={(event) => move(index, -1, event.currentTarget)}><ArrowUp size={17} aria-hidden="true" /></button>
              <button className="button icon-button" type="button" aria-disabled={index === routes.length - 1 || busy}
                aria-label={`Move target ${index + 1} down`} onClick={(event) => move(index, 1, event.currentTarget)}><ArrowDown size={17} aria-hidden="true" /></button>
              <button className="button icon-button" type="button" disabled={routes.length === 1 || busy}
                aria-label={`Remove target ${index + 1}`} onClick={() => setRoutes((previous) => previous.filter((item) => item.rowId !== rowId))}><X size={17} aria-hidden="true" /></button>
            </div>
          </div>
          <div className="draft-fields">
            <div className="field">
              <label htmlFor={`${id}-${rowId}-account`}>Account</label>
              <select name={`account-${rowId}`} id={`${id}-${rowId}-account`} required value={accountId} data-dialog-focus={combo && index === 0 ? "" : undefined}
                onChange={(event) => change(rowId, { accountId: event.target.value })}>
                <option value="">Choose an account</option>
                {accounts.map((account) => <option value={account.id} key={account.id}>
                  {account.label}{account.enabled ? "" : " (disabled)"}
                </option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${id}-${rowId}-model`}>Upstream model ID</label>
              <input name={`model-${rowId}`} id={`${id}-${rowId}-model`} autoCapitalize="none" spellCheck={false} required maxLength={200}
                value={upstreamModel} onChange={(event) => change(rowId, { upstreamModel: event.target.value })} placeholder="Example: gpt-4.1-mini" />
            </div>
          </div>
        </li>)}
      </ol>
      <p role="status" className="visually-hidden">{announcement}</p>
      <button className="button" type="button" disabled={routes.length >= 8 || busy} onClick={() => {
        const route = { rowId: nextId.current++, accountId: accounts[0]?.id ?? "", upstreamModel: "" };
        setRoutes((previous) => [...previous, route]);
      }}><Plus size={17} aria-hidden="true" /> Add target</button>
    </fieldset>
    <div className="choice">
      <input id={`${id}-enabled`} type="checkbox" name="enabled" defaultChecked={combo?.enabled ?? true} />
      <label htmlFor={`${id}-enabled`}>Enable this alias</label>
    </div>
    <FormFooter busy={busy} onClose={onClose} button={combo ? "Save combo" : "Create combo"} />
  </form>;
}

export function KeyEditor({ busy, onClose, onSave }: EditorProps) {
  const id = useId();
  return <form className="editor" aria-label="New router key" action="/admin/api/keys" method="post"
    onSubmit={(event) => submitForm(event, (data) => {
      const days = text(data, "expiresInDays");
      onSave({ label: text(data, "label"), ...(days ? { expiresInDays: Number(days) } : {}) });
    })}>
    <div className="field">
      <label htmlFor={`${id}-label`}>Key name</label>
      <input id={`${id}-label`} name="label" required maxLength={100} placeholder="Example: Local coding assistant" data-dialog-focus />
    </div>
    <div className="field">
      <label htmlFor={`${id}-expires`}>Expires in days (optional)</label>
      <input id={`${id}-expires`} name="expiresInDays" type="number" min={1} max={3650} step={1} />
    </div>
    <FormFooter busy={busy} onClose={onClose} button="Create key" />
  </form>;
}

export function RevealKey({ secret, onClose }: { secret: string; onClose: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const commands = "commandForElement" in HTMLButtonElement.prototype && "CommandEvent" in window;
  const [status, setStatus] = useState("");
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setStatus((previous) => previous === "Copied" ? "Copied\u00a0" : "Copied");
    } catch {
      field.current?.focus();
      field.current?.select();
      setStatus("Clipboard unavailable. Copy the selected key manually.");
    }
  }, [secret]);
  useEffect(() => {
    const target = field.current;
    if (!commands || !target) return;
    function onCommand(event: Event) { if ((event as CommandEvent).command === "--copy") void copy(); }
    target.addEventListener("command", onCommand);
    return () => target.removeEventListener("command", onCommand);
  }, [commands, copy]);
  return <div className="editor">
    <div className="field">
      <label htmlFor={id}>Router API key</label>
      <div className="copy-row">
        <input ref={field} id={id} className="key-value" readOnly value={secret} autoComplete="off" />
        <button className="button" type="button" data-dialog-focus {...(commands ? { command: "--copy", commandFor: id } : {})}
          onClick={commands ? undefined : () => void copy()}><Copy size={17} aria-hidden="true" /> Copy key</button>
      </div>
      <p className="hint copy-status" role="status">{status}</p>
    </div>
    <div className="form-actions"><button className="button primary" type="button" onClick={onClose}>Done</button></div>
  </div>;
}

export function FirecrawlEditor({ configured, busy, onClose, onSave, onClear }: EditorProps & {
  configured: boolean; onClear: () => void;
}) {
  const id = useId();
  return <form className="editor" aria-label="Firecrawl settings" method="post" action="/admin/api/settings/firecrawl"
    onSubmit={(event) => submitForm(event, (data) => onSave({ apiKey: text(data, "apiKey") }))}>
    <div className="field">
      <label htmlFor={`${id}-firecrawl-key`}>{configured ? "Replacement Firecrawl API key" : "Firecrawl API key"}</label>
      <p id={`${id}-firecrawl-help`} className="hint">Encrypted before storage. Enables <code>/v1/webfetch</code> and <code>search: &quot;auto&quot;</code>.</p>
      <input id={`${id}-firecrawl-key`} name="apiKey" type="password" placeholder="fc-..." autoComplete="new-password"
        spellCheck={false} autoCapitalize="none" maxLength={4096} required aria-describedby={`${id}-firecrawl-help`} data-dialog-focus />
    </div>
    <div className="form-actions">
      {configured && <button className="button quiet-danger" type="button" disabled={busy} onClick={onClear}>Remove key</button>}
      <button className="button" type="button" disabled={busy} onClick={onClose}>Cancel</button>
      <button className="button primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save key"}</button>
    </div>
  </form>;
}
