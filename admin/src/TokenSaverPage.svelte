<script lang="ts">
  import { TOKEN_SAVER_LIMITS, type AdminConfig, type TokenSaverSettings } from "../../src/admin/contracts";
  import { saveTokenSaverSettings } from "./api";
  import * as m from "./paraglide/messages.js";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";

  interface Props {
    config: AdminConfig;
    header: HeaderProps;
    onSaved: (settings: TokenSaverSettings) => void;
  }

  let { config, header, onSaved }: Props = $props();
  let savingSettings = $state(false);
  let settingsSaved = $state(false);
  let settingsError = $state("");
  const tokenSaverFields = [
    { key: "minSize", label: m.token_saver_min_size },
    { key: "recentCap", label: m.token_saver_recent_cap },
    { key: "oldCap", label: m.token_saver_old_cap },
  ] as const;

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (savingSettings) return;
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    const settings = {
      enabled: values.has("enabled"), minSize: Number(values.get("minSize")),
      recentCap: Number(values.get("recentCap")), oldCap: Number(values.get("oldCap")),
    };
    settingsSaved = false;
    settingsError = "";
    if (settings.oldCap > settings.recentCap) {
      settingsError = m.token_saver_cap_order();
      form.querySelector<HTMLInputElement>("[name=oldCap]")?.focus();
      return;
    }
    savingSettings = true;
    try {
      onSaved(await saveTokenSaverSettings(settings));
      settingsSaved = true;
    } catch (error) {
      settingsError = error instanceof Error ? error.message : m.token_saver_save_failed();
    } finally {
      savingSettings = false;
    }
  }
</script>

<PageBar
  title={m.token_saver_title()}
  description={m.token_saver_description()}
  {...header}
/>

<section class="workspace-section">
  <form class="skill-card" method="post" onsubmit={saveSettings}
    oninput={() => { settingsSaved = false; settingsError = ""; }}>
    <div class="skill-card-head">
      <span class="muted">{m.dashboard_tokens_saved()} · {config.usageSummary.savedTokensTotal}</span>
      <label class="token-saver-switch" for="token-saver-enabled">
        <input id="token-saver-enabled" name="enabled" type="checkbox" role="switch" {...{ switch: true }}
          checked={config.tokenSaver.enabled} disabled={savingSettings} />
        {m.token_saver_enabled()}
      </label>
    </div>
    <div class="token-saver-fields">
      {#each tokenSaverFields as { key, label } (key)}
        <div class="field">
          <label for={`token-saver-${key}`}>{label()}</label>
          <input id={`token-saver-${key}`} name={key} type="number" inputmode="numeric" step="1" required
            {...TOKEN_SAVER_LIMITS[key]} value={config.tokenSaver[key]} disabled={savingSettings} />
        </div>
      {/each}
    </div>
    <div class="token-saver-actions">
      <button class="button primary" type="submit" disabled={savingSettings}>
        {savingSettings ? m.common_saving() : m.token_saver_save()}
      </button>
      <span role="status" class="muted">{settingsSaved ? m.token_saver_saved() : ""}</span>
    </div>
    {#if settingsError}<p class="form-error" role="alert">{settingsError}</p>{/if}
  </form>
</section>

<style>
  .token-saver-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.75rem; }
  .token-saver-fields input { font-size: max(16px, 1em); min-block-size: max(48px, 3rem); }
  .token-saver-switch, .token-saver-actions { display: flex; align-items: center; gap: 0.75rem; }
  .token-saver-actions { flex-wrap: wrap; }
  .token-saver-actions button, .token-saver-switch { min-block-size: max(48px, 3rem); }
  .token-saver-switch { cursor: pointer; }
  .token-saver-switch input {
    appearance: none;
    margin: 0;
    inline-size: 2.5rem;
    block-size: 1.375rem;
    border: 1px solid var(--control-border);
    border-radius: 1rem;
    background: radial-gradient(circle, var(--secondary) 0.4rem, transparent 0.45rem) left center / 1.25rem 100% no-repeat var(--paper);
    cursor: pointer;
  }
  .token-saver-switch input:checked {
    background-position: right center;
    background-color: var(--accent-pale);
    border-color: var(--accent-text);
  }
  @media (forced-colors: active) { .token-saver-switch input { appearance: auto; background: none; } }
</style>
