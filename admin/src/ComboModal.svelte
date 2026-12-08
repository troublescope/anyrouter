<script lang="ts">
  import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "lucide-svelte";
  import type { AdminConfig, Combo } from "../../src/admin/contracts";
  import { saveCombo, type AccountTestResult } from "./api";
  import { generateAutoCombo, type AutoPreset, type GeneratedRoute } from "./auto-combo";
  import Modal from "./Modal.svelte";
  import ModelCombobox from "./ModelCombobox.svelte";

  interface Props {
    combo?: Combo;
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { combo, config, testResults, onClose, onSaved }: Props = $props();
  let accounts = $derived(config.accounts);

  let id = $state(combo?.id ?? "");
  let enabled = $state(combo?.enabled ?? true);
  let routes = $state<(GeneratedRoute | { accountId: string; upstreamModel: string; reason?: string })[]>(
    combo?.routes.length
      ? combo.routes.map((r) => ({ ...r }))
      : config.accounts[0]
        ? [{ accountId: config.accounts[0].id, upstreamModel: "" }]
        : [],
  );
  let busy = $state(false);
  let error = $state("");

  // Auto combo state (shown in Create mode)
  let selectedPreset = $state<AutoPreset | null>(null);
  let requireTools = $state(false);
  let requireVision = $state(false);
  let minContext = $state(0);
  let autoWarning = $state("");

  let dragIndex = $state<number | null>(null);
  let dragOverIndex = $state<number | null>(null);

  const presets: { id: AutoPreset; label: string }[] = [
    { id: "free", label: "Gratis dulu" },
    { id: "fastest", label: "Tercepat" },
    { id: "cheapest", label: "Termurah" },
    { id: "smart", label: "Terpintar" },
    { id: "coding", label: "Coding" },
  ];

  function modelsForAccount(accountId: string): string[] {
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return [];
    const prefix = `${acc.provider}/`;
    return config.discoveredModels
      .filter((m) => m.startsWith(prefix))
      .map((m) => m.slice(prefix.length));
  }

  function applyAutoCombo(preset: AutoPreset) {
    selectedPreset = preset;
    autoWarning = "";
    const result = generateAutoCombo(config, testResults, {
      preset,
      requireTools,
      requireVision,
      minContext,
    });
    if (result.warning) {
      autoWarning = result.warning;
    }
    if (result.routes.length > 0) {
      routes = result.routes;
      if (!combo && !id.trim()) {
        id = `auto-${preset}`;
      }
    }
  }

  function addRoute() {
    if (!accounts[0] || routes.length >= 8) return;
    routes = [...routes, { accountId: accounts[0].id, upstreamModel: "" }];
  }

  function removeRoute(index: number) {
    if (routes.length <= 1) return;
    routes = routes.filter((_, i) => i !== index);
  }

  function moveRoute(from: number, to: number) {
    if (to < 0 || to >= routes.length || from === to) return;
    const next = [...routes];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    routes = next;
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const alias = id.trim();
    if (!combo && !alias) {
      error = "Model alias is required.";
      return;
    }
    const cleaned = routes.map((r) => ({
      accountId: r.accountId,
      upstreamModel: r.upstreamModel.trim(),
    }));
    if (cleaned.some((r) => !r.accountId || !r.upstreamModel)) {
      error = "Every fallback target needs a provider account and upstream model.";
      return;
    }

    busy = true;
    error = "";
    try {
      await saveCombo(
        combo?.id,
        combo ? { enabled, routes: cleaned } : { id: alias, enabled, routes: cleaned },
      );
      onSaved(combo ? `Updated combo ${combo.id}.` : `Created combo ${alias}.`);
    } catch (err) {
      error = err instanceof Error ? err.message : "Failed to save combo.";
    } finally {
      busy = false;
    }
  }
</script>

<Modal
  title={combo ? "Edit model combo" : "Create model combo"}
  description="Set the alias name and drag targets to order fallback priority."
  {busy}
  {error}
  {onClose}
>
  <form class="editor" onsubmit={handleSubmit}>
    {#if !combo}
      <div class="auto-combo-box">
        <div class="auto-combo-head">
          <strong>Auto combo</strong>
          <span class="hint">Pilih preset untuk mengisi 3 target dari provider Healthy</span>
        </div>

        <div class="preset-pills" role="group" aria-label="Auto combo presets">
          {#each presets as p (p.id)}
            <button
              type="button"
              class={`preset-btn${selectedPreset === p.id ? " active" : ""}`}
              onclick={() => applyAutoCombo(p.id)}
            >
              {p.label}
            </button>
          {/each}
        </div>

        <div class="auto-filters">
          <label class="choice" style="gap: 6px;">
            <input
              type="checkbox"
              bind:checked={requireTools}
              onchange={() => { if (selectedPreset) applyAutoCombo(selectedPreset); }}
            />
            <span>Tool calling</span>
          </label>
          <label class="choice" style="gap: 6px;">
            <input
              type="checkbox"
              bind:checked={requireVision}
              onchange={() => { if (selectedPreset) applyAutoCombo(selectedPreset); }}
            />
            <span>Vision</span>
          </label>
          <label style="display: inline-flex; align-items: center; gap: 6px;">
            <span>Context min</span>
            <select
              bind:value={minContext}
              onchange={() => { if (selectedPreset) applyAutoCombo(selectedPreset); }}
            >
              <option value={0}>Any</option>
              <option value={32000}>32k+</option>
              <option value={64000}>64k+</option>
              <option value={128000}>128k+</option>
              <option value={200000}>200k+</option>
            </select>
          </label>
        </div>

        {#if autoWarning}
          <p class="hint" style="color: var(--warn);">{autoWarning}</p>
        {/if}
      </div>
    {/if}

    <div class="field">
      <label for="combo-id">Model alias</label>
      <input
        id="combo-id"
        type="text"
        bind:value={id}
        readonly={Boolean(combo)}
        placeholder="e.g. gpt-4o"
        required
      />
      <span class="hint">Clients send this name in the <code>model</code> field of <code>/v1/chat/completions</code></span>
    </div>

    <div class="choice">
      <input id="combo-enabled" type="checkbox" bind:checked={enabled} />
      <label for="combo-enabled">Enabled</label>
    </div>

    <fieldset class="route-editor">
      <legend>Fallback order (drag to reorder)</legend>
      <ol class="route-drafts">
        {#each routes as route, index (index)}
          <li
            class={`draft${dragOverIndex === index ? " drag-over" : ""}`}
            draggable={routes.length > 1}
            ondragstart={(e) => {
              dragIndex = index;
              if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
            }}
            ondragover={(e) => {
              e.preventDefault();
              dragOverIndex = index;
            }}
            ondragleave={() => {
              if (dragOverIndex === index) dragOverIndex = null;
            }}
            ondrop={(e) => {
              e.preventDefault();
              if (dragIndex !== null && dragIndex !== index) {
                moveRoute(dragIndex, index);
              }
              dragIndex = null;
              dragOverIndex = null;
            }}
            ondragend={() => {
              dragIndex = null;
              dragOverIndex = null;
            }}
          >
            <div class="draft-top">
              <span style="display: inline-flex; align-items: center; gap: 8px;">
                <GripVertical size={16} strokeWidth={1.5} class="muted" aria-hidden="true" />
                <span class="priority">{index + 1}</span>
                <span class="muted" style="font-size: 12px;">Priority {index + 1}</span>
              </span>
              <div class="draft-actions">
                <button
                  type="button"
                  class="button icon-button quiet"
                  disabled={index === 0}
                  aria-label="Move up"
                  onclick={() => moveRoute(index, index - 1)}
                >
                  <ArrowUp size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="button icon-button quiet"
                  disabled={index === routes.length - 1}
                  aria-label="Move down"
                  onclick={() => moveRoute(index, index + 1)}
                >
                  <ArrowDown size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="button icon-button quiet quiet-danger"
                  disabled={routes.length <= 1}
                  aria-label="Remove target"
                  onclick={() => removeRoute(index)}
                >
                  <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div class="draft-fields">
              <div class="field">
                <label for={`route-acc-${index}`}>Provider account</label>
                <select id={`route-acc-${index}`} bind:value={route.accountId}>
                  {#each accounts as acc (acc.id)}
                    <option value={acc.id}>{acc.label} ({acc.provider})</option>
                  {/each}
                </select>
              </div>
              <div class="field">
                <label for={`route-model-${index}`}>Upstream model</label>
                <ModelCombobox
                  id={`route-model-${index}`}
                  value={route.upstreamModel}
                  options={modelsForAccount(route.accountId)}
                  onChange={(next) => {
                    route.upstreamModel = next;
                    route.reason = undefined;
                  }}
                />
              </div>
            </div>

            {#if route.reason}
              <div class="route-reason">{route.reason}</div>
            {/if}
          </li>
        {/each}
      </ol>

      <button
        type="button"
        class="button quiet"
        disabled={routes.length >= 8 || accounts.length === 0}
        onclick={addRoute}
      >
        <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> Add fallback target
      </button>
    </fieldset>

    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={onClose}>Cancel</button>
      <button type="submit" class="button primary" disabled={busy}>
        {busy ? "Saving…" : combo ? "Save combo" : "Create combo"}
      </button>
    </div>
  </form>
</Modal>
