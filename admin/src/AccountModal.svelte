<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { Copy } from "lucide-svelte";
  import { isCustomProviderType, type ProviderAccount } from "../../src/admin/contracts";
  import {
    pollAntigravityAuth,
    pollFreePiAuth,
    saveAccount,
    startAntigravitySession,
    startFreePiAuth,
    type AntigravitySession,
    type FreePiDeviceSession,
  } from "./api";
  import CustomProviderForm from "./CustomProviderForm.svelte";
  import Modal from "./Modal.svelte";
  import ProviderPicker from "./ProviderPicker.svelte";
  import { providerLabels } from "./health";

  interface Props {
    account?: ProviderAccount;
    providers: string[];
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { account, providers, onClose, onSaved }: Props = $props();

  let provider = $state(untrack(() => account?.provider ?? (providers[0] || "openai")));
  let label = $state(untrack(() => account?.label ?? ""));
  let apiKey = $state("");
  let enabled = $state(untrack(() => account?.enabled ?? true));
  const customType = $derived(isCustomProviderType(provider) ? provider : null);
  let busy = $state(false);
  let error = $state("");

  // FreePi device flow
  let device = $state<FreePiDeviceSession | null>(null);
  let authBusy = $state(false);
  let copiedCode = $state(false);
  let pollController: AbortController | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  // Antigravity OAuth flow (kept stable per modal instance; never regenerated on live refresh)
  let agSession = $state<AntigravitySession | null>(null);
  let agSessionBusy = $state(false);
  let agCopiedLink = $state(false);
  let agCodeInput = $state("");
  let agBusy = $state(false);
  let oauthConnected = $state<{ accountId: string; email?: string } | null>(null);

  let isOAuthProvider = $derived(provider === "freepi" || provider === "antigravity");

  $effect(() => {
    if (provider === "antigravity" && !agSession && !agSessionBusy && !oauthConnected) {
      agSessionBusy = true;
      void startAntigravitySession()
        .then((session) => {
          agSession = session;
        })
        .catch((err) => {
          error = err instanceof Error ? err.message : "Could not initialize Antigravity OAuth link.";
        })
        .finally(() => {
          agSessionBusy = false;
        });
    }
  });

  onDestroy(() => {
    pollController?.abort();
    clearTimeout(pollTimer);
  });

  function parseAntigravityCallback(raw: string, expectedState?: string): { code: string } | { error: string } {
    const trimmed = raw.trim();
    if (!trimmed) return { error: "Paste the callback URL or authorization code first." };

    const looksLikeUrlOrQuery =
      trimmed.includes("://") || trimmed.includes("?") || trimmed.includes("code=") || trimmed.includes("error=");

    if (looksLikeUrlOrQuery) {
      let params: URLSearchParams;
      try {
        const normalized = trimmed.startsWith("http://") || trimmed.startsWith("https://")
          ? trimmed
          : `http://localhost/callback?${trimmed.replace(/^\?/, "")}`;
        params = new URL(normalized).searchParams;
      } catch {
        return { error: "Invalid callback URL format." };
      }

      const oauthErr = params.get("error");
      if (oauthErr) {
        const desc = params.get("error_description");
        return { error: desc ? `Google OAuth error: ${oauthErr} (${desc})` : `Google OAuth error: ${oauthErr}` };
      }

      const callbackState = params.get("state");
      if (expectedState && callbackState && callbackState !== expectedState) {
        return { error: "OAuth state mismatch. Make sure the callback came from the current sign-in link." };
      }

      const code = params.get("code")?.trim();
      if (!code) {
        return { error: "Callback URL does not contain a 'code' parameter." };
      }
      return { code };
    }

    if (/\s/.test(trimmed) || !/^[\x21-\x7e]+$/.test(trimmed) || trimmed.length < 8) {
      return { error: "Invalid authorization code. Paste the full callback URL or the code parameter." };
    }
    return { code: trimmed };
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmedLabel = label.trim() || (provider === "antigravity" ? "Antigravity" : provider === "freepi" ? "FreePi" : "");
    if (!trimmedLabel) {
      error = "Account label is required.";
      return;
    }

    const trimmedKey = apiKey.trim();
    const targetAccountId = account?.id ?? oauthConnected?.accountId;

    if (!targetAccountId && !trimmedKey) {
      error = isOAuthProvider
        ? "Complete OAuth Connect first (or expand Advanced to paste an API key manually)."
        : "API key is required.";
      return;
    }

    busy = true;
    error = "";
    try {
      if (targetAccountId) {
        await saveAccount(targetAccountId, {
          label: trimmedLabel,
          enabled,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        });
        onSaved(account ? "Provider account updated." : "Provider account added.");
      } else {
        await saveAccount(undefined, { label: trimmedLabel, provider, enabled, apiKey: trimmedKey });
        onSaved("Provider account added.");
      }
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to save provider account.";
    } finally {
      busy = false;
    }
  }

  async function beginFreePiLogin() {
    error = "";
    copiedCode = false;
    authBusy = true;
    try {
      const session = await startFreePiAuth();
      device = session;
      startFreePiPolling(session);
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not start FreePi login.";
    } finally {
      authBusy = false;
    }
  }

  function startFreePiPolling(session: FreePiDeviceSession) {
    pollController?.abort();
    clearTimeout(pollTimer);
    const controller = new AbortController();
    pollController = controller;
    let delayMs = session.interval * 1000;
    const deadline = Date.now() + session.expiresIn * 1000;

    async function poll() {
      if (controller.signal.aborted) return;
      if (Date.now() >= deadline) {
        device = null;
        error = "GitHub login timed out. Start again.";
        return;
      }
      try {
        const res = await pollFreePiAuth(
          {
            sessionId: session.sessionId,
            ...(session.pollSecret ? { pollSecret: session.pollSecret } : {}),
            ...(account ? { accountId: account.id } : {}),
            label: label.trim() || "FreePi",
            enabled,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (res.status === "complete") {
          device = null;
          oauthConnected = { accountId: res.accountId };
          return;
        }
        if (res.status === "slow_down") {
          delayMs = res.interval ? Math.max(delayMs, res.interval * 1000) : delayMs + 5000;
        }
        pollTimer = setTimeout(() => void poll(), delayMs);
      } catch (err) {
        if (controller.signal.aborted) return;
        device = null;
        error = err instanceof Error ? err.message : "FreePi login failed.";
      }
    }

    pollTimer = setTimeout(() => void poll(), delayMs);
  }

  function beginAntigravityLogin() {
    if (!agSession?.url) return;
    window.open(agSession.url, "_blank", "noopener,noreferrer");
  }

  function copyAntigravityLink() {
    if (!agSession?.url) return;
    void navigator.clipboard?.writeText(agSession.url).then(() => {
      agCopiedLink = true;
    });
  }

  async function submitAntigravityCode() {
    if (agBusy) return;
    error = "";
    const parsed = parseAntigravityCallback(agCodeInput, agSession?.state);
    if ("error" in parsed) {
      error = parsed.error;
      return;
    }

    agBusy = true;
    try {
      const res = await pollAntigravityAuth({
        code: parsed.code,
        ...(agSession?.state ? { state: agSession.state } : {}),
        ...(account ? { accountId: account.id } : {}),
        label: label.trim() || "Antigravity",
        enabled,
      });
      oauthConnected = { accountId: res.accountId, email: res.email };
      if (!label.trim() && res.email) label = res.email;
      agCodeInput = "";
    } catch (err) {
      error = err instanceof Error ? err.message : "Antigravity token exchange failed.";
    } finally {
      agBusy = false;
    }
  }

  let canSubmit = $derived(
    !busy && (
      Boolean(account) ||
      !isOAuthProvider ||
      Boolean(oauthConnected) ||
      Boolean(apiKey.trim())
    ),
  );
</script>

<Modal
  title={account ? "Edit provider account" : "Add provider account"}
  description={account ? `Update ${account.label} without revealing its stored key.` : "Connect an upstream provider with an API key or OAuth flow."}
  {busy}
  {error}
  {onClose}
>
  <div class="editor">
    <div class="field">
      <span class="field-label">Provider type</span>
      <ProviderPicker
        providers={providers.length ? providers : Object.keys(providerLabels)}
        value={provider}
        disabled={busy || Boolean(account) || Boolean(oauthConnected)}
        onSelect={(id) => {
          provider = id;
          error = "";
        }}
      />
    </div>
    {#if customType}
      {#key customType}
        <CustomProviderForm type={customType} {account} bind:busy bind:error {onClose} {onSaved} />
      {/key}
    {:else}
  <form class="editor" onsubmit={handleSubmit}>
    <div class="field">
      <label for="acc-label">Account label</label>
      <input
        id="acc-label"
        type="text"
        bind:value={label}
        placeholder={provider === "antigravity" ? "e.g. Antigravity (auto-filled from Google email)" : "e.g. OpenRouter Primary"}
        required={!isOAuthProvider}
      />
    </div>

    {#if provider === "freepi"}
      <div class="device-auth-box">
        <div class="device-auth-header">
          <div>
            <strong style="font-size: 13px;">GitHub device login</strong>
            <p class="hint">Connect FreePi without pasting a raw token</p>
          </div>
          {#if oauthConnected}
            <span class="badge active">Connected</span>
          {:else}
            <button type="button" class="button" disabled={authBusy || Boolean(device)} onclick={beginFreePiLogin}>
              {authBusy ? "Starting…" : device ? "Waiting for GitHub…" : "Connect via GitHub"}
            </button>
          {/if}
        </div>
        {#if device}
          <div class="device-auth-steps">
            <div class="device-code-row">
              <span>Code:</span>
              <code>{device.userCode}</code>
              <button
                type="button"
                class="button quiet"
                onclick={() => {
                  void navigator.clipboard?.writeText(device!.userCode).then(() => { copiedCode = true; });
                }}
              >
                <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                {copiedCode ? "Copied" : "Copy"}
              </button>
            </div>
            <div>
              Open <a href={device.verificationUri} target="_blank" rel="noopener noreferrer">{device.verificationUri}</a> and enter the code above.
            </div>
          </div>
        {/if}
      </div>
    {:else if provider === "antigravity"}
      <div class="device-auth-box">
        <div class="device-auth-header">
          <div>
            <strong style="font-size: 13px;">Antigravity OAuth</strong>
            <p class="hint">Sign in with Google, then paste the callback URL or code below</p>
          </div>
          {#if oauthConnected}
            <span class="badge active">
              Connected{oauthConnected.email ? ` · ${oauthConnected.email}` : ""}
            </span>
          {:else}
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <button type="button" class="button" disabled={!agSession || agSessionBusy} onclick={beginAntigravityLogin}>
                Sign in with Google
              </button>
              <button type="button" class="button quiet" disabled={!agSession || agSessionBusy} onclick={copyAntigravityLink}>
                <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                {agCopiedLink ? "Copied link" : "Copy sign-in link"}
              </button>
            </div>
          {/if}
        </div>

        {#if !oauthConnected}
          <div class="device-auth-steps">
            <div class="field">
              <label for="ag-url">Sign-in URL (for another browser or profile)</label>
              <input
                id="ag-url"
                type="text"
                readonly
                class="mono"
                value={agSession?.url ?? (agSessionBusy ? "Generating OAuth link…" : "")}
                aria-label="Google sign-in URL"
              />
            </div>

            <div class="field">
              <label for="ag-code">Callback URL or authorization code</label>
              <div class="copy-row">
                <input
                  id="ag-code"
                  type="text"
                  class="key-value"
                  bind:value={agCodeInput}
                  placeholder="http://localhost:51121/callback?state=...&code=... or code"
                />
                <button
                  type="button"
                  class="button primary"
                  disabled={agBusy || !agCodeInput.trim()}
                  onclick={submitAntigravityCode}
                >
                  {agBusy ? "Connecting…" : "Connect"}
                </button>
              </div>
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if isOAuthProvider}
      <details class="advanced-details">
        <summary>Advanced: paste API key manually</summary>
        <div class="field">
          <label for="acc-key">{account ? "Replace API key / token (optional)" : "API key / token"}</label>
          <input
            id="acc-key"
            type="password"
            bind:value={apiKey}
            placeholder={account ? "Leave blank to keep existing credential" : "Paste token manually"}
            autocomplete="off"
          />
        </div>
      </details>
    {:else}
      <div class="field">
        <label for="acc-key">{account ? "Replace API key (optional)" : "API key"}</label>
        <input
          id="acc-key"
          type="password"
          bind:value={apiKey}
          placeholder={account ? "Leave blank to keep existing key" : "sk-..."}
          autocomplete="off"
        />
      </div>
    {/if}

    <div class="choice">
      <input id="acc-enabled" type="checkbox" bind:checked={enabled} />
      <label for="acc-enabled">Enabled for routing</label>
    </div>

    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={onClose}>Cancel</button>
      <button type="submit" class="button primary" disabled={!canSubmit}>
        {busy ? "Saving…" : account || oauthConnected ? "Save & close" : "Add provider"}
      </button>
    </div>
  </form>
    {/if}
  </div>
</Modal>
