import type { PriceInput, SyncResult } from './admin/contracts';
import { readJson } from './api/json';
import { modelId } from './cost';
import { isRecord } from './providers/types';

const feeds = {
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  openrouter: 'https://openrouter.ai/api/v1/models',
};
type Feed = keyof typeof feeds;

function perMillion(raw: unknown) {
  const rate = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof rate === 'number' && rate >= 0 && Number.isFinite(rate * 1e6) ? rate * 1e6 : null;
}

export function parsePrices(source: Feed, payload: unknown) {
  const prices = new Map<string, PriceInput>();
  const add = (name: string, data: Record<string, unknown>) => {
    const lite = source === 'litellm';
    const model_id = modelId(name);
    // Keep nested paths distinct: vercel_ai_gateway/openai/foo must not
    // overwrite the native openai/foo price when normalizing model names.
    const provider = name.trim().toLowerCase().split('/').slice(0,-1).join('/');
    const input_per_m = perMillion(lite ? data.input_cost_per_token : data.prompt);
    const output_per_m = perMillion(lite ? data.output_cost_per_token : data.completion)
      ?? (lite && data.mode === 'embedding' ? 0 : null);
    if (!model_id || input_per_m === null || output_per_m === null) return;
    prices.set(`${provider}/${model_id}`, {
      model_id, provider, input_per_m, output_per_m,
      cache_read_per_m: perMillion(lite ? data.cache_read_input_token_cost : data.input_cache_read),
      cache_write_per_m: perMillion(lite ? data.cache_creation_input_token_cost : data.input_cache_write),
    });
  };
  if (isRecord(payload)) {
    if (source === 'litellm') {
      for (const [id, value] of Object.entries(payload)) if (id !== 'sample_spec' && isRecord(value)) add(id, value);
    } else if (Array.isArray(payload.data)) {
      for (const value of payload.data) {
        if (isRecord(value) && typeof value.id === 'string' && isRecord(value.pricing)) add(value.id, value.pricing);
      }
    }
  }
  return [...prices.values()];
}

async function syncFeed(db: D1Database, source: Feed): Promise<SyncResult> {
  const result = { source, added: 0, updated: 0, failed: false };
  try {
    const response = await fetch(feeds[source], { signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!response.ok) throw new Error('Pricing unavailable');
    const prices = parsePrices(source, await readJson(response.body, 12 * 1024 * 1024));
    if (!prices.length) throw new Error('No valid prices');
    const statements = [];
    for (let i = 0; i < prices.length; i += 400) {
      const json = JSON.stringify(prices.slice(i, i + 400));
      statements.push(db.prepare(`INSERT OR IGNORE INTO model_pricing
        (model_id,provider,input_per_m,output_per_m,cache_read_per_m,cache_write_per_m,source)
        SELECT value->>'model_id',value->>'provider',value->>'input_per_m',value->>'output_per_m',
          value->>'cache_read_per_m',value->>'cache_write_per_m',? FROM json_each(?)`).bind(source, json));
      statements.push(db.prepare(`UPDATE model_pricing AS p SET input_per_m=value->>'input_per_m',
        output_per_m=value->>'output_per_m', cache_read_per_m=value->>'cache_read_per_m',
        cache_write_per_m=value->>'cache_write_per_m', updated_at=unixepoch()
        FROM json_each(?) WHERE p.source=? AND p.is_override=0
          AND p.model_id=value->>'model_id' AND p.provider=value->>'provider'
          AND (input_per_m IS NOT value->>'input_per_m' OR output_per_m IS NOT value->>'output_per_m'
            OR cache_read_per_m IS NOT value->>'cache_read_per_m' OR cache_write_per_m IS NOT value->>'cache_write_per_m')`).bind(json, source));
    }
    const writes = await db.batch(statements);
    writes.forEach(({meta}, index) => { result[index % 2 ? 'updated' : 'added'] += meta.changes; });
  } catch {
    result.failed = true;
  }
  console[result.failed ? 'warn' : 'log'](JSON.stringify({ message: 'pricing_sync', ...result }));
  return result;
}

export async function syncPrices(db: D1Database, force = false) {
  const lock = await db.prepare(`UPDATE pricing_sync SET lease_until=unixepoch()+120
    WHERE id=1 AND lease_until<=unixepoch() AND (? OR next_sync<=unixepoch()) RETURNING lease_until`)
    .bind(Number(force)).first<number>('lease_until');
  if (!lock) return [];
  const results = await Promise.all([syncFeed(db, 'litellm'), syncFeed(db, 'openrouter')]);
  await db.prepare('UPDATE pricing_sync SET lease_until=0,next_sync=unixepoch()+? WHERE lease_until=?')
    .bind(results.some(r => r.failed) ? 3600 : 86400, lock).run();
  return results;
}

export async function autoSyncPrices(db: D1Database) {
  try { await syncPrices(db); }
  catch { console.warn(JSON.stringify({ message: 'pricing_sync_unavailable' })); }
}
