<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { Copy } from "lucide-svelte";
  import { isCustomProviderType, selectableApiProviders, type ProviderAccount } from "../../src/admin/contracts";
  import {
    pollAntigravityAuth,
    pollFreePiAuth,
    saveAccount,
    startAntigravitySession,
    startFreePiAuth,
    startFreePiDeviceAuth,
    type AntigravitySession,
    type FreePiSession,
  } from "./api";
  import CustomProviderForm from "./CustomProviderForm.svelte";
  import Modal from "./Modal.svelte";
  import ProviderPicker from "./ProviderPicker.svelte";
  import ModelPrefix from "./ModelPrefix.svelte";
  import { providerLabels } from "./health";
  import * as m from "./paraglide/messages.js";

  interface Props {
    account?: ProviderAccount;
    providers: string[];
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { account, providers, onClose, onSaved }: Props = $props();

  let provider = $state(untrack(() => account?.provider ?? (providers[0] || "openai")));
  let upstreamApiType = $state(untrack(() => account?.upstreamApiType ?? (account?.provider === 'xingchi' ? 'responses' : 'chat_completions')));
  let stripUnsupportedParameters = $state(untrack(() => account?.stripUnsupportedParameters ?? false));
  let label = $state(untrack(() => account?.label ?? ""));
  let prefix = $state(untrack(() => account?.prefix ?? ""));
  let apiKey = $state("");
  let proxyUrl = $state("");
  let clearProxy = $state(false);
  let enabled = $state(untrack(() => account?.enabled ?? true));
  const customType = $derived(isCustomProviderType(provider) ? provider : null);
  let busy = $state(false);
  let error = $state("");

  // FreePi Connect (primary) / device-code (fallback) flow
  let device = $state<FreePiSession | null>(null);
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
          error = err instanceof Error ? err.message : m.account_modal_antigravity_init_failed();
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
    if (!trimmed) return { error: m.account_modal_antigravity_paste_first() };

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
        return { error: m.account_modal_antigravity_invalid_url() };
      }

      const oauthErr = params.get("error");
      if (oauthErr) {
        const desc = params.get("error_description");
        return { error: desc ? m.account_modal_antigravity_oauth_error_desc({ error: oauthErr, description: desc }) : m.account_modal_antigravity_oauth_error({ error: oauthErr }) };
      }

      const callbackState = params.get("state");
      if (expectedState && callbackState && callbackState !== expectedState) {
        return { error: m.account_modal_antigravity_state_mismatch() };
      }

      const code = params.get("code")?.trim();
      if (!code) {
        return { error: m.account_modal_antigravity_no_code() };
      }
      return { code };
    }

    if (/\s/.test(trimmed) || !/^[\x21-\x7e]+$/.test(trimmed) || trimmed.length < 8) {
      return { error: m.account_modal_antigravity_invalid_code() };
    }
    return { code: trimmed };
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmedLabel = label.trim() || (provider === "antigravity" ? "Antigravity" : provider === "freepi" ? "FreePi" : "");
    if (!trimmedLabel) {
      error = m.account_modal_label_required();
      return;
    }

    const trimmedKey = apiKey.trim();
    const targetAccountId = account?.id ?? oauthConnected?.accountId;

    if (!targetAccountId && !trimmedKey) {
      error = isOAuthProvider ? m.account_modal_oauth_first() : m.account_modal_api_key_required();
      return;
    }

    const trimmedProxy = proxyUrl.trim();
    const proxyPayload = clearProxy ? { proxyUrl: "" } : trimmedProxy ? { proxyUrl: trimmedProxy } : {};
    const settings = {
      ...(selectableApiProviders.includes(provider) ? { upstreamApiType } : {}),
      ...(stripUnsupportedParameters || account?.stripUnsupportedParameters ? { stripUnsupportedParameters } : {}),
    };

    busy = true;
    error = "";
    try {
      if (targetAccountId) {
        await saveAccount(targetAccountId, {
          label: trimmedLabel,
          prefix,
          enabled,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...proxyPayload,
          ...settings,
        });
        onSaved(account ? m.account_modal_saved_updated() : m.account_modal_saved_added());
      } else {
        await saveAccount(undefined, { label: trimmedLabel, provider, prefix, enabled, apiKey: trimmedKey, ...proxyPayload, ...settings });
        onSaved(m.account_modal_saved_added());
      }
    } catch (err) {
      error = err instanceof Error ? err.message : m.account_modal_save_failed();
    } finally {
      busy = false;
    }
  }

  async function beginFreePiLogin(useDevice = false) {
    error = "";
    copiedCode = false;
    authBusy = true;
    try {
      const session = useDevice ? await startFreePiDeviceAuth() : await startFreePiAuth();
      device = session;
      startFreePiPolling(session);
    } catch (err) {
      error = err instanceof Error ? err.message : m.account_modal_freepi_start_failed();
    } finally {
      authBusy = false;
    }
  }

  function startFreePiPolling(session: FreePiSession) {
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
        error = m.account_modal_freepi_timeout();
        return;
      }
      try {
        const res = await pollFreePiAuth(
          {
            sessionId: session.sessionId,
            ...(session.pollSecret ? { pollSecret: session.pollSecret } : {}),
            flow: session.flow,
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
        error = err instanceof Error ? err.message : m.account_modal_freepi_login_failed();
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
      error = err instanceof Error ? err.message : m.account_modal_antigravity_exchange_failed();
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
  title={account ? m.account_modal_edit_title() : m.account_modal_add_title()}
  description={account ? m.account_modal_edit_description({ label: account.label }) : m.account_modal_add_description()}
  {busy}
  {error}
  {onClose}
>
  <div class="editor">
    <div class="field">
      <span class="field-label">{m.account_modal_provider_type()}</span>
      <ProviderPicker
        providers={providers.length ? providers : Object.keys(providerLabels)}
        value={provider}
        disabled={busy || Boolean(account) || Boolean(oauthConnected)}
        onSelect={(id) => {
          provider = id;
          upstreamApiType = id === 'xingchi' ? 'responses' : 'chat_completions';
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
      <label for="acc-label">{m.account_modal_label()}</label>
      <input
        id="acc-label"
        type="text"
        bind:value={label}
        placeholder={provider === "antigravity" ? m.account_modal_label_placeholder_antigravity() : m.account_modal_label_placeholder()}
        required={!isOAuthProvider}
      />
    </div>

    <ModelPrefix bind:value={prefix} fallback={provider} />
    {#if selectableApiProviders.includes(provider)}
      <div class="field">
        <label for="acc-api">{m.provider_api_type()}</label>
        <select id="acc-api" bind:value={upstreamApiType} aria-describedby="acc-api-hint">
          <option value="chat_completions">Chat Completions</option>
          <option value="responses">Responses</option>
        </select>
        <p class="hint" id="acc-api-hint">{m.provider_api_hint()}</p>
      </div>
    {/if}
    <label class="check" for="acc-strip"><input id="acc-strip" type="checkbox" bind:checked={stripUnsupportedParameters} /> {m.provider_strip()}</label>
    {#if provider === "freepi"}
      <div class="device-auth-box">
        <div class="device-auth-header">
          <div>
            <strong style="font-size: 13px;">{m.account_modal_freepi_title()}</strong>
            <p class="hint">{m.account_modal_freepi_hint()}</p>
          </div>
          {#if oauthConnected}
            <span class="badge active">{m.account_modal_connected()}</span>
          {:else}
            <button type="button" class="button" disabled={authBusy || Boolean(device)} onclick={() => void beginFreePiLogin()}>
              {authBusy ? m.account_modal_freepi_starting() : device ? m.account_modal_freepi_waiting() : m.account_modal_freepi_connect()}
            </button>
          {/if}
        </div>
        {#if device}
          <div class="device-auth-steps">
            {#if device.flow === "connect"}
              <div>{m.account_modal_freepi_connect_open()}</div>
              <div class="device-code-row">
                <span>{m.account_modal_freepi_connect_code()}</span>
              </div>
              <div class="device-code-row">
                <span>{m.account_modal_code_label()}</span>
                <code>{device.confirmCode}</code>
                <button
                  type="button"
                  class="button quiet"
                  onclick={() => {
                    if (device?.flow === "connect") void navigator.clipboard?.writeText(device.confirmCode).then(() => { copiedCode = true; });
                  }}
                >
                  <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                  {copiedCode ? m.common_copied() : m.common_copy()}
                </button>
              </div>
              <div>
                <a href={device.connectUrl} target="_blank" rel="noopener noreferrer">{m.account_modal_freepi_open_connect()}</a>
              </div>
              <div>
                <button type="button" class="button quiet" disabled={authBusy} onclick={() => void beginFreePiLogin(true)}>
                  {m.account_modal_freepi_device_fallback()}
                </button>
              </div>
            {:else}
              <div class="device-code-row">
                <span>{m.account_modal_code_label()}</span>
                <code>{device.userCode}</code>
                <button
                  type="button"
                  class="button quiet"
                  onclick={() => {
                    if (device?.flow === "device") void navigator.clipboard?.writeText(device.userCode).then(() => { copiedCode = true; });
                  }}
                >
                  <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                  {copiedCode ? m.common_copied() : m.common_copy()}
                </button>
              </div>
              <div>
                {m.account_modal_freepi_open_code({ uri: device.verificationUri })}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    {:else if provider === "antigravity"}
      <div class="device-auth-box">
        <div class="device-auth-header">
          <div>
            <strong style="font-size: 13px;">{m.account_modal_antigravity_title()}</strong>
            <p class="hint">{m.account_modal_antigravity_hint()}</p>
          </div>
          {#if oauthConnected}
            <span class="badge active">
              {oauthConnected.email ? m.account_modal_connected_email({ email: oauthConnected.email }) : m.account_modal_connected()}
            </span>
          {:else}
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <button type="button" class="button" disabled={!agSession || agSessionBusy} onclick={beginAntigravityLogin}>
                {m.account_modal_antigravity_sign_in()}
              </button>
              <button type="button" class="button quiet" disabled={!agSession || agSessionBusy} onclick={copyAntigravityLink}>
                <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                {agCopiedLink ? m.account_modal_antigravity_copied_link() : m.account_modal_antigravity_copy_link()}
              </button>
            </div>
          {/if}
        </div>

        {#if !oauthConnected}
          <div class="device-auth-steps">
            <div class="field">
              <label for="ag-url">{m.account_modal_antigravity_url_label()}</label>
              <input
                id="ag-url"
                type="text"
                readonly
                class="mono"
                value={agSession?.url ?? (agSessionBusy ? m.account_modal_antigravity_generating() : "")}
                aria-label={m.account_modal_antigravity_url_aria()}
              />
            </div>

            <div class="field">
              <label for="ag-code">{m.account_modal_antigravity_code_label()}</label>
              <div class="copy-row">
                <input
                  id="ag-code"
                  type="text"
                  class="key-value"
                  bind:value={agCodeInput}
                  placeholder={m.account_modal_antigravity_code_placeholder()}
                />
                <button
                  type="button"
                  class="button primary"
                  disabled={agBusy || !agCodeInput.trim()}
                  onclick={submitAntigravityCode}
                >
                  {agBusy ? m.account_modal_antigravity_connecting() : m.account_modal_antigravity_connect()}
                </button>
              </div>
            </div>
          </div>
        {/if}
      </div>
    {/if}

    {#if isOAuthProvider}
      <details class="advanced-details">
        <summary>{m.account_modal_advanced_oauth()}</summary>
        <div class="field">
          <label for="acc-key">{account ? m.account_modal_replace_key_oauth() : m.account_modal_api_key_oauth()}</label>
          <input
            id="acc-key"
            type="password"
            bind:value={apiKey}
            placeholder={account ? m.account_modal_keep_credential() : m.account_modal_paste_token()}
            autocomplete="off"
          />
        </div>
      </details>
    {:else}
      <div class="field">
        <label for="acc-key">{account ? m.account_modal_replace_key() : m.account_modal_api_key()}</label>
        <input
          id="acc-key"
          type="password"
          bind:value={apiKey}
          placeholder={account ? m.account_modal_keep_key() : "sk-..."}
          autocomplete="off"
        />
      </div>
    {/if}

    <div class="field">
      <label for="acc-proxy">{m.account_modal_proxy_label()}</label>
      <input
        id="acc-proxy"
        type="password"
        bind:value={proxyUrl}
        placeholder={account?.hasProxy ? m.account_modal_proxy_saved() : "socks5://user:pass@host:1080"}
        autocomplete="off"
        spellcheck="false"
      />
      {#if account?.hasProxy}
        <div class="choice">
          <input id="acc-proxy-clear" type="checkbox" bind:checked={clearProxy} />
          <label for="acc-proxy-clear">{m.account_modal_proxy_clear()}</label>
        </div>
      {/if}
    </div>

    <div class="choice">
      <input id="acc-enabled" type="checkbox" bind:checked={enabled} />
      <label for="acc-enabled">{m.account_modal_enabled_routing()}</label>
    </div>

    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={onClose}>{m.common_cancel()}</button>
      <button type="submit" class="button primary" disabled={!canSubmit}>
        {busy ? m.common_saving() : account || oauthConnected ? m.account_modal_save_close() : m.providers_add_provider()}
      </button>
    </div>
  </form>
    {/if}
  </div>
</Modal>
