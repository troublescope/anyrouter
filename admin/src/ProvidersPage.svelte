<script lang="ts">
  import { Plus, RefreshCw } from "lucide-svelte";
  import type { AdminConfig, ProviderAccount } from "../../src/admin/contracts";
  import { remove, resetAccountCooldown, testAccount, type AccountTestResult } from "./api";
  import AccountModal from "./AccountModal.svelte";
  import ProviderModelsModal from "./ProviderModelsModal.svelte";
  import Modal from "./Modal.svelte";
  import PageBar, { type HeaderProps } from "./PageBar.svelte";
  import { getProviderHealth, providerLabels } from "./health";
  import StatusDot from "./StatusDot.svelte";
  import StatusBadge from "./StatusBadge.svelte";
  import { formatLatency, formatNumber } from "./locale";
  import * as m from "./paraglide/messages.js";

  interface Props {
    config: AdminConfig;
    testResults: Record<string, AccountTestResult>;
    header: HeaderProps;
    refreshingModels?: boolean;
    onRefreshModels: () => Promise<void>;
    onTestResult: (accountId: string, result: AccountTestResult) => void;
    onReload: (notice?: string) => Promise<void>;
  }

  let { config, testResults, header, refreshingModels = false, onRefreshModels, onTestResult, onReload }: Props = $props();

  type Panel =
    | { type: "add" }
    | { type: "edit"; account: ProviderAccount }
    | { type: "models"; account: ProviderAccount }
    | { type: 'exact'; account: ProviderAccount }
    | { type: "delete" | "retry"; account: ProviderAccount };

  let panel = $state<Panel | null>(null);
  let payload = $state('');
  let payloadError = $state('');
  let testingId = $state<string | null>(null);
  let testingAll = $state(false);
  let busy = $state(false);
  let deleteError = $state("");
  let now = $state(Date.now());
  $effect(() => {
    if (!config.accounts.some(a => a.cooldownUntilMs && a.cooldownUntilMs > Date.now())) return;
    now = Date.now();
    const timer = setInterval(() => now = Date.now(),1000);
    return () => clearInterval(timer);
  });

  const credentialLabel: Record<ProviderAccount["credentialSource"], string> = $derived({
    encrypted: m.providers_credential_encrypted(),
    "worker-secret": m.providers_credential_worker_secret(),
    missing: m.providers_credential_missing(),
  });

  function submitExact(event: SubmitEvent, id: string) {
    event.preventDefault();
    try {
      const request = JSON.parse(payload);
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError();
      panel = null;
      payload = '';
      void runTest(id, request);
    } catch { payloadError = m.provider_invalid_json(); }
  }

  async function runTest(accountId: string, exact?: object) {
    if (testingId) return;
    testingId = accountId;
    try {
      const result = await testAccount(accountId, exact);
      onTestResult(accountId, result);
      if (!testingAll && (exact || config.accounts.find(account => account.id === accountId)?.custom)) await onReload();
    } catch (err) {
      onTestResult(accountId, {
        ok: false,
        status: 500,
        latencyMs: 0,
        modelCount: 0,
        error: err instanceof Error ? err.message : m.providers_test_failed(),
      });
    } finally {
      testingId = null;
    }
  }

  async function runTestAll() {
    if (testingAll || testingId) return;
    testingAll = true;
    try {
      for (const account of config.accounts) {
        await runTest(account.id);
      }
      if (config.accounts.some(account => account.custom)) await onReload();
    } finally {
      testingAll = false;
    }
  }

  async function clearCooldown(accountId: string) {
    await resetAccountCooldown(accountId);
    await onReload(m.providers_cooldown_cleared());
  }

  async function confirmAction(account: ProviderAccount, retry:boolean) {
    if (busy) return;
    busy = true;
    deleteError = "";
    try {
      if (retry) await resetAccountCooldown(account.id,true);
      else await remove("accounts", account.id);
      panel = null;
      await onReload(retry ? m.providers_cooldown_cleared() : m.providers_deleted_label({ label: account.label }));
    } catch (err) {
      deleteError = err instanceof Error ? err.message : m.providers_delete_failed();
    } finally {
      busy = false;
    }
  }
</script>

<PageBar
  title={m.providers_title()}
  description={m.providers_description()}
  {...header}
>
  {#snippet actions()}
    <button type="button" class="button" disabled={testingAll || !config.accounts.length} onclick={() => void runTestAll()}>
      <span>{testingAll ? m.providers_testing() : m.providers_test_all()}</span>
    </button>
    <button type="button" class="button" disabled={refreshingModels} onclick={() => void onRefreshModels()}>
      <RefreshCw size={16} strokeWidth={1.5} aria-hidden="true" />
      <span>{refreshingModels ? m.providers_refreshing() : m.providers_refresh_models()}</span>
    </button>
    <button type="button" class="button primary" onclick={() => { panel = { type: "add" }; }}>
      <Plus size={16} strokeWidth={1.5} aria-hidden="true" /> {m.providers_add_provider()}
    </button>
  {/snippet}
</PageBar>

<section class="workspace-section">
  <p>{m.providers_policy(config.breaker ?? {percent:50,window:10,minimum:5})}</p>

  {#if config.accounts.length > 0}
    <ul class="rows">
      {#each config.accounts as account (account.id)}
        {@const status = getProviderHealth(account, testResults[account.id], config.recentLogs)}
        {@const probe = testResults[account.id]}
        {@const remaining = Math.ceil(((account.cooldownUntilMs ?? 0)-now)/1000)}
        {@const isCooling = remaining>0}
        <li class="row">
          <div class="row-content">
            <h3 style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><StatusDot {...status}/>{account.label} {#if (account.custom?.upstreamApiType ?? account.upstreamApiType) === 'responses' || (!account.upstreamApiType && account.provider === 'xingchi')}<span class="badge">Responses</span>{/if}</h3>
            <p aria-live="polite">
              {#if status.health === "off"}{status.label} · {/if}
              {providerLabels[account.provider] ?? account.provider}
              {#if account.prefix}<code>{account.prefix}/</code>{/if}
              <span class="meta-divider"></span>
              {credentialLabel[account.credentialSource]}
              {#if account.hasProxy}
                <span class="meta-divider"></span>
                {m.providers_proxy_badge()}
              {/if}
              {#if probe}
                <span class="meta-divider"></span>
                {m.providers_probe_http({ status: formatNumber(probe.status), latency: formatNumber(probe.latencyMs) })}
                {probe.ok ? (probe.details ? m.providers_probe_connected() : m.providers_probe_models({ count: probe.modelCount })) : m.providers_test_failed()}
              {/if}
            </p>
            {#if isCooling}<p>{account.needsReauth ? m.providers_rejected() : m.status_cooldown()} · HTTP {account.cooldownStatus} · {remaining}s</p>{/if}
            {#if probe?.details?.strippedParameters?.length}<p>{m.provider_stripped()}: {probe.details.strippedParameters.join(', ')}</p>{/if}
            {#each probe?.details?.errors ?? [] as detail}
              {#if detail !== probe?.error}<details><summary>{m.provider_upstream_error()}</summary><code>{detail}</code></details>{/if}
            {/each}
            {#if probe?.error}
              <details><summary>{(/responses api|\/v1\/responses/i).test(probe.error) ? m.endpoint_disabled() : m.providers_probe_error({ error: String(probe.status) })}</summary>{probe.error}</details>
            {/if}
            {#if probe?.details?.requestBodies.length}
              <details class="probe-details">
                <summary>{probe.details.requestBodies.length === 1 ? m.providers_request_body_one() : m.providers_request_bodies_other()}</summary>
                <pre><code>{probe.details.requestBodies.join("\n\n")}</code></pre>
              </details>
            {/if}
          </div>
          <div>{#if status.health==='degraded'}<span class="badge warn">{status.label}</span>{:else}<StatusBadge {...status} cooling={isCooling}/>{/if}</div>
          <div class="row-actions">
            <button type="button" class="button" disabled={testingId === account.id} onclick={() => void runTest(account.id)}>
              {testingId === account.id ? m.providers_testing() : m.providers_test_connection()}
            </button>
            <button type="button" class="button" disabled={!!testingId || testingAll} onclick={() => {
              payloadError = '';
              payload = JSON.stringify({ model: account.custom?.models[0]?.id ?? '', messages: [{ role: 'user', content: 'hi' }] }, null, 2);
              panel = { type: 'exact', account };
            }}>{m.provider_exact()}</button>
            {#if !account.custom}
              <button type="button" class="button" onclick={() => { panel = { type: "models", account }; }}>
                {m.providers_models_button()}
              </button>
            {/if}
            {#if isCooling && account.needsReauth}
              <button class="button" onclick={() => { deleteError=''; panel={type:'retry',account}; }}>{m.providers_retry_now()}</button>
            {:else if isCooling}
              <button type="button" class="button" onclick={() => void clearCooldown(account.id)}>
                {m.providers_reset()}
              </button>
            {/if}
            <button type="button" class="button" onclick={() => { panel = { type: "edit", account }; }}>
              {m.common_edit()}
            </button>
            <button type="button" class="button quiet-danger" onclick={() => { deleteError = ""; panel = { type: "delete", account }; }}>
              {m.common_delete()}
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">{m.providers_empty()}</p>
  {/if}
</section>

{#if panel?.type === "add"}
  <AccountModal
    providers={config.providers}
    onClose={() => { panel = null; }}
    onSaved={(msg) => { panel = null; void onReload(msg); }}
  />
{:else if panel?.type === "edit"}
  <AccountModal
    account={panel.account}
    providers={config.providers}
    onClose={() => { panel = null; }}
    onSaved={(msg) => { panel = null; void onReload(msg); }}
  />
{:else if panel?.type === "models"}
  <ProviderModelsModal
    account={panel.account}
    onClose={() => { panel = null; }}
    onSaved={(msg) => { panel = null; void onReload(msg); }}
  />
{:else if panel?.type === 'exact'}
  {@const target = panel.account}
  <Modal title={m.provider_exact()} description={target.label} error={payloadError} onClose={() => { panel = null; payload = ''; }}>
    <form class="field" onsubmit={event => submitExact(event, target.id)}>
      <label for="probe-request">{m.provider_payload()}</label>
      <textarea id="probe-request" name="request" rows="12" spellcheck="false" required bind:value={payload}></textarea>
      <button type="submit" class="button primary">{m.provider_exact()}</button>
    </form>
  </Modal>
{:else if panel}
  {@const target = panel.account}
  {@const retry = panel.type==='retry'}
  <Modal
    title={retry ? m.providers_retry_now() : m.providers_delete_title()}
    description={retry ? m.providers_retry_confirm({label:target.label}) : m.providers_delete_description({ label: target.label })}
    {busy}
    error={deleteError}
    onClose={() => { panel = null; }}
  >
    <div class="form-actions">
      <button type="button" class="button quiet" disabled={busy} onclick={() => { panel = null; }}>{m.common_cancel()}</button>
      <button type="button" class="button danger" disabled={busy} onclick={() => void confirmAction(target,retry)}>
        {retry ? m.providers_retry_now() : busy ? m.common_deleting() : m.common_delete()}
      </button>
    </div>
  </Modal>
{/if}

<style>
  .probe-details { margin-block-start: 4px; font-size: 12px; }
  .probe-details summary { cursor: pointer; }
  .probe-details pre { white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 240px; overflow-y: auto; }
</style>
