<script lang="ts">
  import { onMount } from 'svelte';
  import type { CostStats, CostGroup, ModelPrice } from '../../src/admin/contracts';
  import { loadCosts, loadPrices, removePrice, savePrice, syncPrices } from './api';
  import { intlLocale, formatNumber } from './locale';
  import * as m from './paraglide/messages.js';
  import PageBar, { type HeaderProps } from './PageBar.svelte';
  import StatTile from './StatTile.svelte';
  import Modal from './Modal.svelte';

  let { header }: { header: HeaderProps } = $props();
  let data = $state.raw<CostStats>();
  let prices = $state.raw<ModelPrice[]>([]);
  let pricing = $state(false);
  let editing = $state<Partial<ModelPrice>>();
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let search = $state('');
  let limit = $state(50);
  let filtered = $derived(prices.filter(p => `${p.model_id} ${p.provider} ${p.source}`.includes(search.trim().toLowerCase())));
  let idr = $state(false);
  let rate = $state(16000);
  const date = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0,10);
  const initial = { from: date(29), to: date(0) };
  let filters = $state({ ...initial, token_name: '', model: '', provider: '' });
  let period = $state(initial);
  const fields = [ ['from', m.cost_from], ['to', m.cost_to], ['token_name', m.cost_key],
    ['model', m.dashboard_col_model], ['provider', m.cost_provider] ] as const;
  const rates = [['input_per_m', 'Input'], ['output_per_m','Output'],
    ['cache_read_per_m', m.cost_read()], ['cache_write_per_m', m.cost_write()]] as const;

  function money(cost: number | null) {
    if (cost == null) return '—';
    const value = cost * (idr ? rate : 1);
    return new Intl.NumberFormat(intlLocale(), { style: 'currency', currency: idr ? 'IDR' : 'USD',
      maximumFractionDigits: value < 0.01 ? 10 : value < 1 ? 5 : 2 }).format(value);
  }

  function currency(useIdr: boolean, exchange = rate) {
    if (!(exchange > 0 && Number.isFinite(exchange))) return;
    idr = useIdr;
    rate = exchange;
    try { localStorage.setItem('cost-display', JSON.stringify({ idr, rate })); } catch { /* session only */ }
  }

  async function refresh(action?: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = notice = '';
    try {
      if (action) await action();
      editing = undefined;
      if (pricing) prices = await loadPrices();
      else {
        const query = { ...filters };
        data = await loadCosts(new URLSearchParams(query));
        period = query;
      }
    } catch (e) { error = String(e); }
    finally { busy = false; }
  }

  async function sync() {
    const results = await syncPrices();
    notice = results.map(r => `${r.source} · ${r.failed ? m.cost_sync_error() : m.cost_sync_result(r)}`).join(' / ') || m.common_syncing();
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const optional = (key: string) => form.get(key) ? Number(form.get(key)) : null;
    void refresh(() => savePrice({
      model_id: String(form.get('model_id')), provider: String(form.get('provider')),
      input_per_m: Number(form.get('input_per_m')), output_per_m: Number(form.get('output_per_m')),
      cache_read_per_m: optional('cache_read_per_m'), cache_write_per_m: optional('cache_write_per_m'),
    }));
  }

  onMount(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('cost-display') ?? 'null');
      if (saved) currency(saved.idr, saved.rate);
    } catch { /* defaults */ }
    void refresh();
  });
</script>

<PageBar title={m.cost_title()} description={m.cost_desc()} {...header}>
  {#snippet actions()}
    <button class="button" disabled={busy} onclick={() => { pricing = !pricing; void refresh(); }}>
      {pricing ? m.cost_title() : m.cost_prices()}
    </button>
  {/snippet}
</PageBar>

{#snippet breakdown(title: string, rows: CostGroup[], daily = false)}
  {@const peak = Math.max(0, ...rows.map(row => row.cost ?? 0))}
  <section class="skill-card">
    {#if daily && rows.length}
      {@const start = Date.parse(period.from)}
      {@const days = (Date.parse(period.to) - start) / 86400000 + 1}
      <div class="skill-card-head"><h2>{title}</h2><strong>{money(rows.some(row => row.cost != null) ? rows.reduce((sum,row) => sum + (row.cost ?? 0),0) : null)}</strong></div>
      <figure>
        <svg class="chart" width="100%" height="130" aria-hidden="true">
          {#each [0, 32, 64, 96, 128] as y}<line x2="100%" y1={y} y2={y} stroke="var(--line)" />{/each}
          {#each rows as row}
            {@const x = ((Date.parse(row.name) - start) / 86400000 + 0.5) * 100 / days}
            {@const width = Math.min(7, 78 / days)}
            {@const height = peak && row.cost ? Math.max(2, 124 * row.cost / peak) : 2}
            <rect x={`${x-width/2}%`} y={128-height} width={`${width}%`} height={height} rx="2" class:unknown={row.cost == null}>
              <title>{row.name} · {row.cost == null ? m.cost_unknown() : money(row.cost)}</title>
            </rect>
          {/each}
        </svg>
        <figcaption class="skill-card-head muted"><span>{period.from}</span><span>{period.to}</span></figcaption>
      </figure>
    {:else}<h2>{title}</h2>{/if}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
    <div class="scroll" tabindex="0" role="region" aria-label={title}>
      <table aria-label={title}>
        <thead><tr><th scope="col">{title}</th><th scope="col">{m.dashboard_col_tokens()}</th><th scope="col">{m.dashboard_col_cost()}</th></tr></thead>
        <tbody>
          {#each rows as row}
            <tr><th scope="row">{row.name}</th><td>{formatNumber(row.tokens)}</td>
              <td class="amount">{money(row.cost)}
                <svg height="3" width="100%" aria-hidden="true"><rect height="3" width={`${peak ? (row.cost ?? 0) / peak * 100 : 0}%`} /></svg>
              </td>
            </tr>
          {:else}<tr><td colspan="3">{m.no_data()}</td></tr>{/each}
        </tbody>
      </table>
    </div>
  </section>
{/snippet}

<div class="workspace-section costs" aria-busy={busy}>
  {#if error && !editing}<p class="form-error" role="alert">{error} <button class="button" onclick={() => refresh()}>{m.common_retry()}</button></p>{/if}
  {#if busy}<p role="status">{m.common_syncing()}</p>{/if}
  {#if pricing}
    <section class="skill-card">
      <div class="skill-card-head">
        <h2>{m.cost_prices()}</h2>
        <div class="skill-actions">
          <button class="button" disabled={busy} onclick={() => refresh(sync)}>{m.cost_sync()}</button>
          <button class="button primary" disabled={busy} onclick={() => editing = {}}>{m.cost_new()}</button>
        </div>
      </div>
      <p class="muted">{m.cost_hint()}</p>
      {#if notice}<p role="status">{notice}</p>{/if}
      <label class="field">{m.cost_search()}<input type="search" bind:value={search} oninput={() => limit = 50} /></label>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
      <div class="scroll catalog" role="region" tabindex="0" aria-label={m.cost_prices()}>
        <table aria-label={m.cost_prices()}>
          <thead><tr>{#each [m.dashboard_col_model(),m.cost_provider(),m.cost_source(), ...rates.map(r => r[1]), m.common_edit()] as title}<th scope="col">{title}</th>{/each}</tr></thead>
          <tbody>
            {#each filtered.slice(0,limit) as p}
              <tr><th scope="row">{p.model_id}</th><td>{p.provider || '—'}</td>
                <td><span class="badge" class:active={p.is_override}>{p.source}</span></td>
                {#each rates as [key]}<td>{p[key] ?? '—'}</td>{/each}
                <td><button class="button quiet" disabled={busy} onclick={() => editing = p}>{m.common_edit()}</button>
                  {#if p.source === 'manual'}<button class="button quiet-danger" disabled={busy} onclick={() => refresh(() => removePrice(p))}>{m.common_delete()}</button>{/if}
                </td>
              </tr>
            {:else}<tr><td colspan="8">{m.no_data()}</td></tr>{/each}
          </tbody>
        </table>
        {#if filtered.length > limit}<button class="button" onclick={() => limit += 100}>{m.cost_more()} · {filtered.length - limit}</button>{/if}
      </div>
    </section>
  {:else}
    <div class="skill-actions">
      {#each ['USD','IDR'] as code}
        <button class="button" class:primary={idr === (code === 'IDR')} aria-pressed={idr === (code === 'IDR')} onclick={() => currency(code === 'IDR')}>{code}</button>
      {/each}
      {#if idr}<label class="exchange">{m.cost_exchange()} <span class="field"><input required type="number" min="0.01" step="any" value={rate} onchange={e => currency(true,e.currentTarget.valueAsNumber)} /></span></label>{/if}
    </div>
    {#if data}
      <div class="stats-grid">
        <StatTile label={m.cost_today()} value={money(data.today)} />
        <StatTile label={m.cost_week()} value={money(data.week)} />
        <StatTile label={m.cost_month()} value={money(data.month)} />
        <StatTile label={m.cost_tokens()} value={data.daily.reduce((n,row) => n + row.tokens,0)} />
      </div>
    {/if}
    <form class="filters" onsubmit={e => { e.preventDefault(); void refresh(); }}>
      {#each fields as [key,label], i}
        <label class="field">{label()}<input type={i < 2 ? 'date' : 'text'} required={i < 2} bind:value={filters[key]} /></label>
      {/each}
      <button class="button" disabled={busy}>{m.cost_filter()}</button>
    </form>
    {#if data}
      {@const count = data.daily.reduce((n,row) => n + row.unknown,0)}
      <p class="muted">{m.cost_excluded({count})}</p>
      {@render breakdown(m.cost_daily(),data.daily,true)}
      <div class="pair">
        {@render breakdown(m.dashboard_col_model(),data.models)}
        {@render breakdown(m.cost_key(),data.keys)}
      </div>
      <section class="skill-card">
        <h2>{m.cost_recent()}</h2>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
        <div class="scroll" role="region" tabindex="0" aria-label={m.cost_recent()}>
          <table aria-label={m.cost_recent()}>
            <thead><tr>{#each [m.dashboard_col_time(),m.cost_key(),m.dashboard_col_model(),m.cost_provider(),m.dashboard_col_status(),'Input','Output',m.dashboard_col_cost()] as title}<th scope="col">{title}</th>{/each}</tr></thead>
            <tbody>
              {#each data.recent as row (row.id)}
                <tr><th scope="row">{new Date(row.created_at*1000).toISOString().slice(5,19).replace('T',' ')}</th>
                  <td>{row.token_name ?? '—'}</td><td>{row.model}</td><td>{row.provider}</td><td>{row.status}</td>
                  <td>{formatNumber(row.input_tokens + row.cache_write_tokens)}</td><td>{formatNumber(row.output_tokens)}</td>
                  <td>{#if row.estimated}<span class="badge warn">{m.cost_estimated()}</span>{/if}
                    {#if row.cost_usd == null}<span class="badge">{m.cost_unknown()}</span>{:else}{money(row.cost_usd)}{/if}</td>
                </tr>
              {:else}<tr><td colspan="8">{m.no_data()}</td></tr>{/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
  {/if}
</div>

{#if editing}
  <Modal title={m.cost_override()} description={m.cost_hint()} {busy} {error} onClose={() => { editing = undefined; error = ''; }}>
    <form class="editor" onsubmit={save}>
      <label class="field">{m.dashboard_col_model()}<input required name="model_id" value={editing.model_id ?? ''} readonly={!!editing.model_id} /></label>
      <label class="field">{m.cost_provider()}<input name="provider" value={editing.provider ?? ''} readonly={editing.source === 'manual'} /></label>
      <div class="pair">
        {#each rates as [key,label], i}
          <label class="field">{label}<input name={key} type="number" min="0" step="any" required={i < 2} value={editing[key] ?? ''} /></label>
        {/each}
      </div>
      <button class="button primary" disabled={busy}>{m.custom_provider_save_changes()}</button>
    </form>
  </Modal>
{/if}

<style>
  .costs,.pair,.filters,.editor { display:grid; gap:var(--space-4); min-width:0; }
  .costs { grid-template-columns:minmax(0,1fr); }
  h2 { font-size:var(--type-title); font-weight:600; }
  .pair { grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr)); }
  .filters { grid-template-columns:repeat(auto-fit,minmax(9rem,1fr)); align-items:end; gap:8px; }
  .field,.exchange { font-size:13px; }
  .exchange { display:flex; gap:8px; align-items:center; }
  .scroll { overflow:auto; max-height:22rem; }
  .catalog { max-height:60vh; }
  table { width:100%; border-spacing:0; font-size:13px; white-space:nowrap; font-variant-numeric:tabular-nums; }
  th,td { padding:10px; text-align:end; border-bottom:1px solid var(--line); font-weight:400; }
  th:first-child { text-align:start; }
  thead { position:sticky; top:0; background:var(--surface-raised); color:var(--secondary); }
  tbody tr:hover { background:var(--surface-hover); }
  .amount { width:48%; font-family:var(--font-mono); }
  svg { display:block; margin-top:4px; fill:var(--accent); }
  .amount svg { background:var(--line); }
  figure { margin:0; font-size:12px; }
  .chart rect:hover { fill:var(--accent-hover); }
  .chart .unknown { fill:var(--muted); }
</style>
