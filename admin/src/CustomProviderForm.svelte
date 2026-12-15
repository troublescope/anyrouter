<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    DEFAULT_ANTHROPIC_VERSION, DEFAULT_CUSTOM_TIMEOUT_MS, MAX_CUSTOM_MODELS,
    type CustomProviderModel, type CustomProviderSettings, type CustomProviderType, type ProviderAccount,
  } from "../../src/admin/contracts";
  import { fetchCustomModels, saveAccount } from "./api";
  import ModelPrefix from "./ModelPrefix.svelte";
  import { customNames, customPrefix, parseEndpoint } from "../../src/custom-models";
  import * as m from "./paraglide/messages.js";

  interface Props {
    type: CustomProviderType;
    account?: ProviderAccount;
    busy: boolean;
    error: string;
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { type, account, busy = $bindable(), error = $bindable(), onClose, onSaved }: Props = $props();
  const initial = untrack(() => account);
  const saved = initial?.custom;
  let stripUnsupportedParameters = $state(initial?.stripUnsupportedParameters ?? false);
  const prefix = $props.id();
  let isAnthropic = $derived(type === "anthropic-compatible");
  let name = $state(initial?.label ?? "");
  let modelPrefix = $state(saved?.prefix ?? "");
  let enabled = $state(initial?.enabled ?? true);
  let baseUrl = $state(saved?.base_url ?? "");
  let upstreamApiType = $state(saved?.upstreamApiType ?? "chat_completions");
  let apiKey = $state("");
  let authStyle = $state<CustomProviderSettings["auth_style"]>(saved?.auth_style ?? untrack(() => isAnthropic ? "x-api-key" : "bearer"));
  let version = $state(saved?.anthropic_version ?? DEFAULT_ANTHROPIC_VERSION);
  let timeout = $state<number | undefined>(saved?.request_timeout_ms ?? DEFAULT_CUSTOM_TIMEOUT_MS);
  let extraHeaders = $state("");
  let proxyUrl = $state("");
  let clearProxy = $state(false);
  let source = $state<CustomProviderSettings["models_source"]>(saved?.models_source ?? "manual");
  let fetching = $state(false);
  let notice = $state("");
  let baseUrlInput: HTMLInputElement;
  let keyInput: HTMLInputElement;
  let fetchController: AbortController | undefined;
  let nextRow = 0;
  function toDraft(model: CustomProviderModel) {
    return { row: ++nextRow, open: !model.id, ...model, alias: model.alias ?? "", efforts: model.reasoning_efforts?.join(", ") ?? "" };
  }
  let models = $state((saved?.models ?? []).map(toDraft));
  let example = $derived.by(() => {
    const first = models[0];
    const id = first?.alias.trim() || first?.id.trim() || "muse";
    return customNames(models.map(model => ({ id: model.id.trim(), alias: model.alias.trim() || undefined }))).get(id) ?? id;
  });
  function capabilitiesList() {
    return [
      ["supports_tools", m.custom_provider_cap_tools()], ["supports_vision", m.custom_provider_cap_vision()], ["supports_reasoning", m.custom_provider_cap_reasoning()],
    ] as const;
  }

  onDestroy(() => fetchController?.abort());

  function connection() {
    let headers: unknown;
    if (extraHeaders.trim()) {
      try { headers = JSON.parse(extraHeaders); } catch { throw new Error(m.custom_provider_headers_invalid()); }
      if (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some((value) => typeof value !== "string")) {
        throw new Error(m.custom_provider_headers_invalid());
      }
    }
    return {
      base_url: baseUrl.trim(), prefix: modelPrefix.trim(), auth_style: authStyle, request_timeout_ms: timeout,
      ...(isAnthropic ? { anthropic_version: version } : { upstreamApiType }),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(headers ? { extra_headers: headers } : {}),
    };
  }

  async function fetchModels() {
    if (busy || fetching || !baseUrlInput.reportValidity() || !keyInput.reportValidity()) return;
    error = "";
    notice = "";
    fetching = true;
    const controller = fetchController = new AbortController();
    try {
      const input = connection();
      const result = await fetchCustomModels({ ...input, type, ...(initial ? { accountId: initial.id } : {}) }, controller.signal);
      if (controller.signal.aborted || JSON.stringify(input) !== JSON.stringify(connection())) return;
      const endpoint = parseEndpoint(input.base_url, type);
      if (endpoint && input.base_url !== saved?.base_url) {
        baseUrl = endpoint.base;
        if (endpoint.api) upstreamApiType = endpoint.api;
      }
      if (!name.trim()) name = new URL(baseUrl).hostname;
      const names = new Set(models.flatMap(({ id, alias }) => [id.trim(), alias.trim()]));
      const added = result.models.filter(({ id }) => !names.has(id)).slice(0, MAX_CUSTOM_MODELS - models.length);
      models = [...models, ...added.map(toDraft)];
      source = "fetch";
      notice = added.length ? m.custom_provider_fetch_added({ count: added.length }) : m.custom_provider_fetch_none();
    } catch (err) {
      if (!controller.signal.aborted) error = err instanceof Error ? err.message : m.custom_provider_fetch_failed();
    } finally {
      fetchController = undefined;
      fetching = false;
    }
  }

  function revealInvalidModel(event: Event) {
    const details = (event.currentTarget as HTMLInputElement).closest("details");
    if (details) details.open = true;
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || fetching) return;
    busy = true;
    error = "";
    try {
      const trimmedProxy = proxyUrl.trim();
      await saveAccount(initial?.id, {
        ...connection(), ...(initial ? {} : { type }), name, enabled, models_source: source,
        ...(stripUnsupportedParameters || initial?.stripUnsupportedParameters ? { stripUnsupportedParameters } : {}),
        ...(clearProxy ? { proxyUrl: "" } : trimmedProxy ? { proxyUrl: trimmedProxy } : {}),
        models: models.map(({ row: _row, open: _open, alias, efforts, ...model }) => ({ ...model, alias: alias.trim() || undefined,
          reasoning_efforts: model.supports_reasoning === false || !efforts.trim() ? undefined : [...new Set(efforts.split(",").map(value => value.trim()))],
        })),
      });
      apiKey = "";
      extraHeaders = "";
      onSaved(initial ? m.account_modal_saved_updated() : m.account_modal_saved_added());
    } catch (err) {
      error = err instanceof Error ? err.message : m.custom_provider_save_failed();
    } finally {
      busy = false;
    }
  }
</script>

<form class="editor custom-provider" method="post" action="/admin/api/accounts" aria-label={m.custom_provider_aria()} onsubmit={submit}>
  <div class="field">
    <label for="{prefix}-name">{m.custom_provider_name()}</label>
    <input id="{prefix}-name" name="name" bind:value={name} maxlength="100" required />
  </div>
  <ModelPrefix bind:value={modelPrefix} fallback={customPrefix(type)} model={example} />
  <label class="check" for="{prefix}-strip"><input id="{prefix}-strip" type="checkbox" bind:checked={stripUnsupportedParameters} /> {m.provider_strip()}</label>
  <div class="field">
    <label for="{prefix}-url">{m.custom_provider_url()}</label>
    <input id="{prefix}-url" name="base_url" type="url" bind:this={baseUrlInput} bind:value={baseUrl} required maxlength="2048"
      autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="{prefix}-url-hint" />
    <span id="{prefix}-url-hint" class="hint">
      {isAnthropic ? m.custom_provider_url_hint_anthropic() : m.custom_provider_url_hint_openai()}
    </span>
  </div>
  <div class="field">
    <label for="{prefix}-key">{initial ? m.custom_provider_replace_key() : m.custom_provider_api_key()}</label>
    <input id="{prefix}-key" name="apiKey" type="password" autocomplete="new-password" maxlength="4096"
      bind:this={keyInput} bind:value={apiKey} required={!initial} aria-describedby="{prefix}-key-hint" />
    <span class="hint" id="{prefix}-key-hint">{initial ? m.custom_provider_keep_key_hint() : m.custom_provider_new_key_hint()}</span>
  </div>
  <button type="button" class="button" disabled={busy || fetching} onclick={fetchModels}>{fetching ? m.custom_provider_fetching() : m.custom_provider_fetch_models()}</button>
  <p class="hint" role="status">{notice || m.custom_provider_fetch_hint()}</p>
  <div class="field">
    <label for="{prefix}-auth">{m.custom_provider_auth()}</label>
    <select id="{prefix}-auth" name="auth_style" bind:value={authStyle}>
      <option value="bearer">{m.custom_provider_auth_bearer()}</option>
      <option value="x-api-key">{m.custom_provider_auth_x_api_key()}</option>
    </select>
  </div>
  {#if !isAnthropic}
    <div class="field">
      <label for="{prefix}-api">{m.provider_api_type()}</label>
      <select id="{prefix}-api" bind:value={upstreamApiType} aria-describedby="{prefix}-hint">
        <option value="chat_completions">Chat Completions</option>
        <option value="responses">Responses</option>
      </select>
      <p class="hint" id="{prefix}-hint">{m.provider_api_hint()}</p>
    </div>
  {/if}
  {#if isAnthropic}
    <div class="field">
      <label for="{prefix}-version">{m.custom_provider_anthropic_version()}</label>
      <input id="{prefix}-version" name="anthropic_version" bind:value={version} pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}" required />
    </div>
  {/if}
  <div class="field">
    <label for="{prefix}-timeout">{m.custom_provider_timeout()}</label>
    <input id="{prefix}-timeout" name="request_timeout_ms" type="number" min="1" max="300000" bind:value={timeout} required />
  </div>
  <div class="field">
    <label for="{prefix}-headers">{m.custom_provider_headers_label()}</label>
    <textarea id="{prefix}-headers" name="extra_headers" class="mono" bind:value={extraHeaders} rows="3" spellcheck="false"
      aria-describedby="{prefix}-headers-hint" placeholder={'{"user-agent": "MyGateway/1.0"}'}></textarea>
    <span class="hint" id="{prefix}-headers-hint">
      {saved?.has_extra_headers ? m.custom_provider_headers_saved_hint() : m.custom_provider_headers_hint()}
    </span>
  </div>
  <div class="field">
    <label for="{prefix}-proxy">{m.account_modal_proxy_label()}</label>
    <input id="{prefix}-proxy" name="proxyUrl" type="password" autocomplete="off" spellcheck="false"
      bind:value={proxyUrl} placeholder={initial?.hasProxy ? m.account_modal_proxy_saved() : "socks5://user:pass@host:1080"} />
    {#if initial?.hasProxy}
      <div class="choice">
        <input id="{prefix}-proxy-clear" type="checkbox" bind:checked={clearProxy} />
        <label for="{prefix}-proxy-clear">{m.account_modal_proxy_clear()}</label>
      </div>
    {/if}
  </div>
  <div class="choice">
    <input id="{prefix}-enabled" name="enabled" type="checkbox" bind:checked={enabled} />
    <label for="{prefix}-enabled">{m.custom_provider_enabled()}</label>
  </div>

  <fieldset class="route-editor model-editor">
    <legend>{m.custom_provider_models_legend({ source: source === "fetch" ? m.custom_provider_models_imported() : m.custom_provider_models_manual() })}</legend>
    <div class="choice-row">
      <button type="button" class="button" disabled={busy || fetching || models.length >= MAX_CUSTOM_MODELS} onclick={() => models.push(toDraft({ id: "" }))}>{m.custom_provider_add_model()}</button>
    </div>
    {#each models as model (model.row)}
      {@const field = `${prefix}-model-${model.row}`}
      <details class="draft" open={model.open}>
        <summary>{model.id || m.custom_provider_new_model()}</summary>
        <div class="draft-fields">
          <div class="field">
            <label for="{field}-id">{m.custom_provider_upstream_id()}</label>
            <input id="{field}-id" name="{field}-id" bind:value={model.id} maxlength="200" required autocapitalize="none" spellcheck="false" oninvalid={revealInvalidModel} />
          </div>
          <div class="field">
            <label for="{field}-alias">{m.custom_provider_alias()}</label>
            <input id="{field}-alias" name="{field}-alias" bind:value={model.alias} maxlength="200" autocapitalize="none" spellcheck="false" />
          </div>
          <div class="field">
            <label for="{field}-context">{m.custom_provider_context()}</label>
            <input id="{field}-context" name="{field}-context" type="number" min="1" bind:value={model.context_length} oninvalid={revealInvalidModel} />
          </div>
          {#each capabilitiesList() as [flag, label] (flag)}
            <div class="field">
              <label for="{field}-{flag}">{label}</label>
              <select id="{field}-{flag}" name="{field}-{flag}" bind:value={model[flag]}>
                <option value={undefined}>{m.custom_provider_unknown()}</option>
                <option value={true}>{m.custom_provider_supported()}</option>
                <option value={false}>{m.custom_provider_not_supported()}</option>
              </select>
            </div>
          {/each}
          {#if model.supports_reasoning !== false}
            <div class="field">
              <label for="{field}-efforts">{m.custom_provider_efforts()}</label>
              <input id="{field}-efforts" name="{field}-efforts" bind:value={model.efforts} placeholder="low, medium, high"
                pattern={'(?!default\\b)[a-z][a-z0-9_\\-]{0,31}(?:, *(?!default\\b)[a-z][a-z0-9_\\-]{0,31}){0,15}'}
                autocapitalize="none" spellcheck="false" oninvalid={revealInvalidModel} />
            </div>
          {/if}
        </div>
        <button type="button" class="button quiet-danger remove-model" disabled={busy} onclick={() => { models = models.filter(({ row }) => row !== model.row); }}>
          {m.custom_provider_remove_model()}
        </button>
      </details>
    {/each}
  </fieldset>

  <div class="form-actions">
    <button type="button" class="button quiet" disabled={busy} onclick={onClose}>{m.common_cancel()}</button>
    <button type="submit" class="button primary" disabled={busy || fetching}>{busy ? m.common_saving() : initial ? m.custom_provider_save_changes() : m.providers_add_provider()}</button>
  </div>
</form>

<style>
  .model-editor { display: grid; gap: 8px; }
  .model-editor summary { overflow-wrap: anywhere; cursor: pointer; }
  .remove-model { margin-block-start: 8px; }
  textarea {
    box-sizing: border-box;
    min-inline-size: 0;
    inline-size: 100%;
    max-inline-size: 100%;
    resize: vertical;
    padding: 8px 10px;
    border: 1px solid var(--control-border);
    border-radius: 8px;
    background: var(--paper);
    color: var(--ink);
  }
  @media (max-width: 639px) {
    .custom-provider :is(input:not([type="checkbox"]), select, textarea) { font-size: max(1rem, 1em); }
    .custom-provider :is(input:not([type="checkbox"]), select, textarea, button, summary, .choice label) { min-block-size: 48px; }
    .model-editor summary { align-content: center; }
  }
</style>
