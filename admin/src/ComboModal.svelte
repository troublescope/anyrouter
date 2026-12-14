<script lang="ts">
  import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "lucide-svelte";
  import { untrack } from "svelte";
  import { accountPrefix, namesByPrefix } from "../../src/custom-models";
  import type { AdminConfig, Combo, ComboStrategy, ComboTarget } from "../../src/admin/contracts";
  import { saveCombo, type AccountTestResult } from "./api";
  import { generateAutoCombo, type AutoPreset } from "./auto-combo";
  import Modal from "./Modal.svelte";
  import ModelCombobox from "./ModelCombobox.svelte";
  import * as m from "./paraglide/messages.js";

  interface Props {
    combo?: Combo;
    /** Bare catalog model id to prefill as a single route in create mode (Models → Route action). */
    prefillModel?: string;
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    onClose: () => void;
    onSaved: (message: string) => void;
  }

  let { combo, prefillModel, config, testResults, onClose, onSaved }: Props = $props();
  let accounts = $derived(config.accounts);

  // The modal owns a draft initialized when it opens, not on a config refresh.
  let id = $state(untrack(() => combo?.id ?? ""));
  let enabled = $state(untrack(() => combo?.enabled ?? true));
  let strategy = $state<ComboStrategy>(untrack(() => combo?.strategy ?? "priority"));
  function prefill(id: string) {
    const names = namesByPrefix(config.accounts);
    for (const account of config.accounts) {
      const prefix = account.prefix ?? accountPrefix(account.provider, account.custom);
      if (!account.enabled || !id.startsWith(`${prefix}/`)) continue;
      const name = id.slice(prefix.length + 1);
      const upstreamModel = account.custom ? account.custom.models.find(model => names.get(prefix)?.get(model.alias ?? model.id) === name)?.id : name;
      if (upstreamModel) return [{ accountId: account.id, upstreamModel, weight: 1 }];
    }
    return [];
  }
  let routes = $state<(ComboTarget & { reason?: string })[]>(untrack(() =>
    combo?.routes.length
      ? combo.routes.map((r) => ({ ...r, weight: r.weight ?? 1 }))
      : prefillModel && config.accounts[0]
        ? prefill(prefillModel)
        : config.accounts[0]
          ? [{ accountId: config.accounts[0].id, upstreamModel: "", weight: 1 }]
          : [],
  ));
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

  const presets: { id: AutoPreset; label: string }[] = $derived([
    { id: "free", label: m.combo_modal_preset_free() },
    { id: "fastest", label: m.combo_modal_preset_fastest() },
    { id: "cheapest", label: m.combo_modal_preset_cheapest() },
    { id: "smart", label: m.combo_modal_preset_smart() },
    { id: "coding", label: m.combo_modal_preset_coding() },
  ]);

  function modelsForAccount(accountId: string): string[] {
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return [];
    if (acc.custom) return acc.custom.models.map(({ id }) => id);
    const prefix = `${acc.prefix ?? acc.provider}/`;
    return config.discoveredModels
      .filter((m) => m.startsWith(prefix))
      .map((m) => m.slice(prefix.length));
  }

  function applyAutoCombo(preset: AutoPreset) {
    const newPreset = selectedPreset !== preset;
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
      routes = result.routes.map((route) => ({ ...route, weight: 1 }));
      if (newPreset) strategy = preset === "fastest" ? "fastest" : preset === "free" || preset === "cheapest" ? "cheapest" : "priority";
      if (!combo && !id.trim()) {
        id = `auto-${preset}`;
      }
    }
  }

  function addRoute() {
    if (!accounts[0] || routes.length >= 8) return;
    routes = [...routes, { accountId: accounts[0].id, upstreamModel: "", weight: 1 }];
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
      error = m.combo_modal_alias_required();
      return;
    }
    const cleaned = routes.map((r) => ({
      accountId: r.accountId,
      upstreamModel: r.upstreamModel.trim(),
      weight: r.weight ?? 1,
    }));
    if (cleaned.some((r) => !r.accountId || !r.upstreamModel)) {
      error = m.combo_modal_target_required();
      return;
    }

    busy = true;
    error = "";
    try {
      await saveCombo(
        combo?.id,
        combo ? { enabled, strategy, routes: cleaned } : { id: alias, enabled, strategy, routes: cleaned },
      );
      onSaved(combo ? m.combo_modal_updated({ id: combo.id }) : m.combo_modal_created({ id: alias }));
    } catch (err) {
      error = err instanceof Error ? err.message : m.combo_modal_save_failed();
    } finally {
      busy = false;
    }
  }
</script>

<Modal
  title={combo ? m.combo_modal_edit_title() : m.combo_modal_create_title()}
  description={m.combo_modal_description()}
  {busy}
  {error}
  {onClose}
>
  <form class="editor" onsubmit={handleSubmit}>
    {#if !combo}
      <div class="auto-combo-box">
        <div class="auto-combo-head">
          <strong>{m.combo_modal_auto_title()}</strong>
          <span class="hint">{m.combo_modal_auto_hint()}</span>
        </div>

        <div class="preset-pills" role="group" aria-label={m.combo_modal_auto_presets_aria()}>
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
            <span>{m.combo_modal_tool_calling()}</span>
          </label>
          <label class="choice" style="gap: 6px;">
            <input
              type="checkbox"
              bind:checked={requireVision}
              onchange={() => { if (selectedPreset) applyAutoCombo(selectedPreset); }}
            />
            <span>{m.combo_modal_vision()}</span>
          </label>
          <label style="display: inline-flex; align-items: center; gap: 6px;">
            <span>{m.combo_modal_context_min()}</span>
            <select
              bind:value={minContext}
              onchange={() => { if (selectedPreset) applyAutoCombo(selectedPreset); }}
            >
              <option value={0}>{m.combo_modal_context_any()}</option>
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
      <label for="combo-id">{m.combo_modal_model_alias()}</label>
      <input
        id="combo-id"
        type="text"
        bind:value={id}
        readonly={Boolean(combo)}
        placeholder={m.combo_modal_model_alias_placeholder()}
        required
      />
      <span class="hint">{m.combo_modal_model_alias_hint({ field: "model", path: "/v1/chat/completions" })}</span>
    </div>

    <div class="choice">
      <input id="combo-enabled" type="checkbox" bind:checked={enabled} />
      <label for="combo-enabled">{m.combo_modal_enabled()}</label>
    </div>

    <div class="field">
      <label for="combo-strategy">{m.combo_modal_strategy()}</label>
      <select id="combo-strategy" name="strategy" bind:value={strategy}>
        <option value="priority">{m.combo_modal_strategy_priority()}</option>
        <option value="round_robin">{m.combo_modal_strategy_round_robin()}</option>
        <option value="weighted">{m.combo_modal_strategy_weighted()}</option>
        <option value="fastest">{m.combo_modal_strategy_fastest()}</option>
        <option value="cheapest">{m.combo_modal_strategy_cheapest()}</option>
      </select>
    </div>

    <fieldset class="route-editor">
      <legend>{m.combo_modal_fallback_order()}</legend>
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
                <span class="muted" style="font-size: 12px;">{m.combo_modal_priority_n({ index: index + 1 })}</span>
              </span>
              <div class="draft-actions">
                <button
                  type="button"
                  class="button icon-button quiet"
                  disabled={index === 0}
                  aria-label={m.combo_modal_move_up()}
                  onclick={() => moveRoute(index, index - 1)}
                >
                  <ArrowUp size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="button icon-button quiet"
                  disabled={index === routes.length - 1}
                  aria-label={m.combo_modal_move_down()}
                  onclick={() => moveRoute(index, index + 1)}
                >
                  <ArrowDown size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="button icon-button quiet quiet-danger"
                  disabled={routes.length <= 1}
                  aria-label={m.combo_modal_remove_target()}
                  onclick={() => removeRoute(index)}
                >
                  <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div class="draft-fields">
              <div class="field">
                <label for={`route-acc-${index}`}>{m.combo_modal_provider_account()}</label>
                <select id={`route-acc-${index}`} bind:value={route.accountId}>
                  {#each accounts as acc (acc.id)}
                    <option value={acc.id}>{acc.label} ({acc.provider})</option>
                  {/each}
                </select>
              </div>
              <div class="field">
                <label for={`route-model-${index}`}>{m.combo_modal_upstream_model()}</label>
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

            {#if strategy === "weighted"}
              <div class="field">
                <label for={`route-weight-${index}`}>{m.combo_modal_weight_for({ index: index + 1 })}</label>
                <input id={`route-weight-${index}`} name={`weight-${index}`} type="number" min="1" max="1000" required bind:value={route.weight} />
              </div>
            {/if}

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
        <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> {m.combo_modal_add_target()}
      </button>
    </fieldset>

    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={onClose}>{m.common_cancel()}</button>
      <button type="submit" class="button primary" disabled={busy}>
        {busy ? m.common_saving() : combo ? m.combo_modal_save_combo() : m.combo_modal_create_combo()}
      </button>
    </div>
  </form>
</Modal>
