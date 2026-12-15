import { z } from 'zod';
import { modelId } from '../cost';
import type { CostGroup, CostStats } from './contracts';

const rate = z.number().nonnegative().max(1e9);
export const priceKey = z.object({
  model_id: z.string().trim().max(300).transform(modelId).pipe(z.string().min(1)),
  provider: z.string().trim().toLowerCase().max(100).default(''),
});
export const manualPrice = priceKey.extend({
  input_per_m: rate, output_per_m: rate,
  cache_read_per_m: rate.nullable().default(null), cache_write_per_m: rate.nullable().default(null),
});
export const costQuery = z.object({
  from: z.iso.date().optional(), to: z.iso.date().optional(),
  model: z.string().max(300).optional(), provider: z.string().max(100).optional(), token_name: z.string().max(300).optional(),
}).refine(({from,to}) => !from || !to || from <= to);

const costFilter = `FROM usage_logs WHERE prompt_tokens IS NOT NULL
  AND (?1 IS NULL OR token_name=?1) AND (?2 IS NULL OR model=?2) AND (?3 IS NULL OR provider=?3)`;
const costPeriod = `AND created_at>=unixepoch(coalesce(?4,date('now','-29 days')))
  AND created_at<unixepoch(coalesce(?5,date('now')),'+1 day')`;
const costMeasures = `sum(cost_usd) AS cost, count(*) AS requests, count(*)-count(cost_usd) AS unknown,
  sum(prompt_tokens+coalesce(completion_tokens,0)) AS tokens`;

export async function costStats(db: D1Database, query: z.infer<typeof costQuery>): Promise<CostStats> {
  const filters = [query.token_name || null, query.model || null, query.provider || null];
  const period = [...filters, query.from ?? null, query.to ?? null];
  const [summary, daily, models, keys, recent] = await db.batch([
    db.prepare(`SELECT sum(cost_usd) FILTER (WHERE created_at>=unixepoch('now','start of day')) AS today,
      sum(cost_usd) FILTER (WHERE created_at>=unixepoch('now','start of day','-6 days')) AS week,
      sum(cost_usd) FILTER (WHERE created_at>=unixepoch('now','start of month')) AS month
      ${costFilter} AND created_at>=min(unixepoch('now','start of day','-6 days'),unixepoch('now','start of month'))`).bind(...filters),
    db.prepare(`SELECT date(created_at,'unixepoch') AS name, ${costMeasures} ${costFilter} ${costPeriod} GROUP BY 1 ORDER BY 1`).bind(...period),
    db.prepare(`SELECT model AS name, ${costMeasures} ${costFilter} ${costPeriod} GROUP BY 1 ORDER BY cost DESC`).bind(...period),
    db.prepare(`SELECT coalesce(token_name,'—') AS name, ${costMeasures} ${costFilter} ${costPeriod} GROUP BY 1 ORDER BY cost DESC`).bind(...period),
    db.prepare(`SELECT id,created_at,model,provider,token_name,status,input_tokens,output_tokens,cached_tokens,
      cache_write_tokens,cost_usd,estimated ${costFilter} ${costPeriod} ORDER BY created_at DESC,rowid DESC LIMIT 50`).bind(...period),
  ]);
  return {
    ...summary!.results[0] as Pick<CostStats,'today'|'week'|'month'>,
    daily: daily!.results as unknown as CostGroup[], models: models!.results as unknown as CostGroup[],
    keys: keys!.results as unknown as CostGroup[], recent: recent!.results as CostStats['recent'],
  };
}
