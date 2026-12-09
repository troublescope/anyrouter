<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    DEFAULT_ANTHROPIC_VERSION, DEFAULT_CUSTOM_TIMEOUT_MS, MAX_CUSTOM_MODELS,
    type CustomProviderModel, type CustomProviderSettings, type CustomProviderType, type ProviderAccount,
  } from "../../src/admin/contracts";
  import { fetchCustomModels, saveAccount } from "./api";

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
  const prefix = $props.id();
  let isAnthropic = $derived(type === "anthropic-compatible");
  let name = $state(initial?.label ?? "");
  let enabled = $state(initial?.enabled ?? true);
  let baseUrl = $state(saved?.base_url ?? "");
  let apiKey = $state("");
  let authStyle = $state<CustomProviderSettings["auth_style"]>(saved?.auth_style ?? untrack(() => isAnthropic ? "x-api-key" : "bearer"));
  let version = $state(saved?.anthropic_version ?? DEFAULT_ANTHROPIC_VERSION);
  let timeout = $state<number | undefined>(saved?.request_timeout_ms ?? DEFAULT_CUSTOM_TIMEOUT_MS);
  let extraHeaders = $state("");
  let source = $state<CustomProviderSettings["models_source"]>(saved?.models_source ?? "manual");
  let fetching = $state(false);
  let notice = $state("");
  let baseUrlInput: HTMLInputElement;
  let keyInput: HTMLInputElement;
  let fetchController: AbortController | undefined;
  let nextRow = 0;
  function toDraft(model: CustomProviderModel) {
    return { row: ++nextRow, open: !model.id, ...model, alias: model.alias ?? "" };
  }
  let models = $state((saved?.models ?? []).map(toDraft));
  const capabilities = [
    ["supports_tools", "Tools"], ["supports_vision", "Vision"], ["supports_reasoning", "Reasoning"],
  ] as const;

  onDestroy(() => fetchController?.abort());

  function connection() {
    let headers: unknown;
    if (extraHeaders.trim()) {
      try { headers = JSON.parse(extraHeaders); } catch { throw new Error("Extra headers must be a JSON object with string values."); }
      if (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some((value) => typeof value !== "string")) {
        throw new Error("Extra headers must be a JSON object with string values.");
      }
    }
    return {
      base_url: baseUrl.trim(), auth_style: authStyle, request_timeout_ms: timeout,
      ...(isAnthropic ? { anthropic_version: version } : {}),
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
      const result = await fetchCustomModels({ ...connection(), type, ...(initial ? { accountId: initial.id } : {}) }, controller.signal);
      if (controller.signal.aborted) return;
      const names = new Set(models.flatMap(({ id, alias }) => [id.trim(), alias.trim()]));
      const added = result.models.filter(({ id }) => !names.has(id)).slice(0, MAX_CUSTOM_MODELS - models.length);
      models = [...models, ...added.map(toDraft)];
      source = "fetch";
      notice = added.length ? `Added ${added.length} model${added.length === 1 ? "" : "s"}. You can edit them before saving.`
        : "No new models were added. You can still edit the list manually.";
    } catch (err) {
      if (!controller.signal.aborted) error = err instanceof Error ? err.message : "Could not fetch models.";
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
      await saveAccount(initial?.id, {
        ...connection(), ...(initial ? {} : { type }), name, enabled, models_source: source,
        models: models.map(({ row: _row, open: _open, alias, ...model }) => ({ ...model, alias: alias.trim() || undefined })),
      });
      apiKey = "";
      extraHeaders = "";
      onSaved(initial ? "Provider account updated." : "Provider account added.");
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not save the provider.";
    } finally {
      busy = false;
    }
  }
</script>

<form class="editor custom-provider" method="post" action="/admin/api/accounts" aria-label="Custom provider settings" onsubmit={submit}>
  <div class="field">
    <label for="{prefix}-name">Name (required)</label>
    <input id="{prefix}-name" name="name" bind:value={name} maxlength="100" required />
  </div>
  <div class="field">
    <label for="{prefix}-url">HTTPS base URL (required)</label>
    <input id="{prefix}-url" name="base_url" type="url" bind:this={baseUrlInput} bind:value={baseUrl} required maxlength="2048"
      autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="{prefix}-url-hint" />
    <span id="{prefix}-url-hint" class="hint">
      {isAnthropic ? "Use the URL before /v1/messages, e.g. https://gateway.example.com." : "Use the URL before /chat/completions, e.g. https://gateway.example.com/v1."}
    </span>
  </div>
  <div class="field">
    <label for="{prefix}-key">{initial ? "Replace API key (optional)" : "API key (required)"}</label>
    <input id="{prefix}-key" name="apiKey" type="password" autocomplete="new-password" maxlength="4096"
      bind:this={keyInput} bind:value={apiKey} required={!initial} aria-describedby="{prefix}-key-hint" />
    <span class="hint" id="{prefix}-key-hint">{initial ? "Leave blank to keep the encrypted key." : "The key is encrypted and never shown again."}</span>
  </div>
  <div class="field">
    <label for="{prefix}-auth">Authentication</label>
    <select id="{prefix}-auth" name="auth_style" bind:value={authStyle}>
      <option value="bearer">Bearer token</option>
      <option value="x-api-key">x-api-key header</option>
    </select>
  </div>
  {#if isAnthropic}
    <div class="field">
      <label for="{prefix}-version">Anthropic version (required)</label>
      <input id="{prefix}-version" name="anthropic_version" bind:value={version} pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}" required />
    </div>
  {/if}
  <div class="field">
    <label for="{prefix}-timeout">Request timeout (ms)</label>
    <input id="{prefix}-timeout" name="request_timeout_ms" type="number" min="1" max="300000" bind:value={timeout} required />
  </div>
  <div class="field">
    <label for="{prefix}-headers">Extra headers (optional JSON)</label>
    <textarea id="{prefix}-headers" name="extra_headers" class="mono" bind:value={extraHeaders} rows="3" spellcheck="false"
      aria-describedby="{prefix}-headers-hint" placeholder={'{"user-agent": "MyGateway/1.0"}'}></textarea>
    <span class="hint" id="{prefix}-headers-hint">
      {saved?.has_extra_headers ? "Saved headers are hidden. Leave blank to keep them, enter {} to clear, or enter a new object to replace them." : "Header values are encrypted. Use the authentication field for the API key."}
    </span>
  </div>
  <div class="choice">
    <input id="{prefix}-enabled" name="enabled" type="checkbox" bind:checked={enabled} />
    <label for="{prefix}-enabled">Enabled for routing</label>
  </div>

  <fieldset class="route-editor model-editor">
    <legend>Models ({source === "fetch" ? "imported and editable" : "manual"})</legend>
    <div class="choice-row">
      <button type="button" class="button" disabled={busy || fetching || models.length >= MAX_CUSTOM_MODELS} onclick={() => models.push(toDraft({ id: "" }))}>Add model</button>
      <button type="button" class="button" disabled={busy || fetching} onclick={fetchModels}>{fetching ? "Fetching…" : "Fetch models"}</button>
    </div>
    <p class="hint" role="status">{notice || "Fetch models adds entries from /v1/models without replacing your edits."}</p>
    {#each models as model (model.row)}
      {@const field = `${prefix}-model-${model.row}`}
      <details class="draft" open={model.open}>
        <summary>{model.id || "New model"}</summary>
        <div class="draft-fields">
          <div class="field">
            <label for="{field}-id">Upstream ID (required)</label>
            <input id="{field}-id" name="{field}-id" bind:value={model.id} maxlength="200" required autocapitalize="none" spellcheck="false" oninvalid={revealInvalidModel} />
          </div>
          <div class="field">
            <label for="{field}-alias">Alias (optional)</label>
            <input id="{field}-alias" name="{field}-alias" bind:value={model.alias} maxlength="200" autocapitalize="none" spellcheck="false" />
          </div>
          <div class="field">
            <label for="{field}-context">Context length (tokens)</label>
            <input id="{field}-context" name="{field}-context" type="number" min="1" bind:value={model.context_length} oninvalid={revealInvalidModel} />
          </div>
          {#each capabilities as [flag, label] (flag)}
            <div class="field">
              <label for="{field}-{flag}">{label}</label>
              <select id="{field}-{flag}" name="{field}-{flag}" bind:value={model[flag]}>
                <option value={undefined}>Unknown</option>
                <option value={true}>Supported</option>
                <option value={false}>Not supported</option>
              </select>
            </div>
          {/each}
        </div>
        <button type="button" class="button quiet-danger remove-model" disabled={busy} onclick={() => { models = models.filter(({ row }) => row !== model.row); }}>
          Remove model
        </button>
      </details>
    {/each}
  </fieldset>

  <div class="form-actions">
    <button type="button" class="button quiet" disabled={busy} onclick={onClose}>Cancel</button>
    <button type="submit" class="button primary" disabled={busy || fetching}>{busy ? "Saving…" : initial ? "Save changes" : "Add provider"}</button>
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
