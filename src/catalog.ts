import { decryptCredential } from "./credentials";
import { adapters } from "./providers";
import { noteFreePiClientVersion } from "./providers/freepi";
import type { ProviderName } from "./providers/types";
import { readProviderKeys } from "./storage";
import type { RouteTarget } from "./storage";

const CATALOG_TTL_SECONDS = 300;

interface AccountCredentialRow {
  account_id: string;
  provider: ProviderName;
  secret_ref: string;
  iv: string | null;
  ciphertext: string | null;
}

export interface ListedModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

export function parseProviderModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as { data?: unknown; models?: unknown };
  const items = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const ids: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { id?: unknown; unavailable?: unknown };
    if (entry.unavailable === true) continue;
    if (typeof entry.id === "string" && entry.id.trim()) ids.push(entry.id.trim());
  }
  return ids;
}

/**
 * Apply the per-account model selection (provider_models): no rows = every
 * catalog model active; rows exist = only enabled rows are active.
 */
async function filterSelectedModels(db: D1Database, accountId: string, ids: string[]): Promise<string[]> {
  const { results } = await db.prepare("SELECT model_id, enabled FROM provider_models WHERE account_id = ?")
    .bind(accountId).all<{ model_id: string; enabled: number }>().catch(() => ({ results: [] as { model_id: string; enabled: number }[] }));
  if (!results.length) return ids;
  const enabled = new Set(results.filter((r) => r.enabled === 1).map((r) => r.model_id));
  return ids.filter((id) => enabled.has(id));
}

async function fetchAccountModels(env: Env, row: AccountCredentialRow, apiKey: string): Promise<string[]> {
  const adapter = adapters[row.provider];
  if (!adapter?.models) return [];
  const cacheKey = `catalog:v1:${row.provider}:${row.account_id}`;
  const cached = await env.SEARCH_CACHE.get<string[]>(cacheKey, "json").catch(() => null);
  if (Array.isArray(cached)) return filterSelectedModels(env.DB, row.account_id, cached);

  const { url, headers } = await adapter.models(apiKey);
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5_000), redirect: "follow" });
    if (!res.ok) return [];
    const payload: unknown = await res.json();
    // /client-version also carries the current CLI version and cost arm FreePi requests must echo.
    if (row.provider === "freepi") noteFreePiClientVersion(payload, apiKey);
    const ids = parseProviderModelIds(payload);
    if (ids.length) {
      await env.SEARCH_CACHE.put(cacheKey, JSON.stringify(ids), { expirationTtl: CATALOG_TTL_SECONDS }).catch(() => {});
    }
    return filterSelectedModels(env.DB, row.account_id, ids);
  } catch {
    return [];
  }
}

export async function discoverPrefixedModels(env: Env): Promise<ListedModel[]> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow>();
  if (!results.length) return [];

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const discovered = await Promise.all(results.map(async (row) => {
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return [];
    }
    if (!apiKey) return [];
    const ids = await fetchAccountModels(env, row, apiKey);
    return ids.map((id) => ({ provider: row.provider, id: `${row.provider}/${id}` }));
  }));

  const seen = new Set<string>();
  const created = Math.floor(Date.now() / 1000);
  const models: ListedModel[] = [];
  for (const group of discovered) {
    for (const item of group) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({ id: item.id, object: "model", created, owned_by: item.provider });
    }
  }
  return models;
}

export async function findPrefixedTargets(db: D1Database, model: string): Promise<RouteTarget[] | null> {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  const prefix = model.slice(0, slash);
  if (!(prefix in adapters)) return null;
  const upstreamModel = model.slice(slash + 1);

  const { results } = await db.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.provider = ? AND a.enabled = 1 ORDER BY a.created_at, a.id`).bind(prefix).all<AccountCredentialRow>();
  if (!results.length) return null;

  // Per-account model selection gates prefixed routing too: an account with
  // selection rows only serves its enabled models (combos are unaffected).
  const accountIds = results.map((r) => r.account_id);
  const placeholders = accountIds.map(() => "?").join(", ");
  const { results: selection } = await db.prepare(
    `SELECT account_id, model_id, enabled FROM provider_models WHERE account_id IN (${placeholders})`,
  ).bind(...accountIds).all<{ account_id: string; model_id: string; enabled: number }>()
    .catch(() => ({ results: [] as { account_id: string; model_id: string; enabled: number }[] }));
  const selectedByAccount = new Map<string, Set<string>>();
  for (const row of selection) {
    if (!selectedByAccount.has(row.account_id)) selectedByAccount.set(row.account_id, new Set());
    if (row.enabled === 1) selectedByAccount.get(row.account_id)!.add(row.model_id);
  }
  const gated = results.filter((r) => {
    const enabled = selectedByAccount.get(r.account_id);
    return !enabled || enabled.has(upstreamModel);
  });
  if (!gated.length) return null;

  return gated.map(({ account_id, provider, secret_ref, iv, ciphertext }) => ({
    account_id,
    provider,
    secret_ref,
    upstream_model: upstreamModel,
    credential: iv && ciphertext ? { iv, ciphertext } : null,
  }));
}

function pickAutoModelForAccount(provider: ProviderName, ids: string[]): string | undefined {
  if (!ids.length) return undefined;
  const preferred = provider === "openrouter"
    ? ids.find((id) => id.endsWith(":free") && !id.includes("guard") && !id.includes("embed"))
    : ids.find((id) => /flash|mini|auto|sonnet|gpt-4o/i.test(id) && !/embed|tts|whisper|image/i.test(id));
  return preferred ?? ids.find((id) => !/embed|tts|whisper|image|moderation/i.test(id)) ?? ids[0];
}

/**
 * Resolves either the virtual `"auto"` combo (one top model per enabled account)
 * or an unprefixed model name matched across all enabled accounts' catalogs.
 */
export async function findAutoTargets(env: Env, model: string): Promise<RouteTarget[] | null> {
  const { results } = await env.DB.prepare(`SELECT a.id AS account_id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a
    LEFT JOIN provider_credentials k ON k.account_id = a.id
    WHERE a.enabled = 1 ORDER BY a.created_at, a.id`).all<AccountCredentialRow>();
  if (!results.length) return null;

  let legacy: ReadonlyMap<string, string> = new Map();
  try { legacy = readProviderKeys(env.PROVIDER_API_KEYS); } catch {}

  const targets: RouteTarget[] = [];
  await Promise.all(results.map(async (row) => {
    let apiKey: string | undefined;
    try {
      apiKey = row.iv && row.ciphertext
        ? await decryptCredential(env.ADMIN_CREDENTIALS_KEY, row.account_id, { iv: row.iv, ciphertext: row.ciphertext })
        : legacy.get(row.secret_ref);
    } catch {
      return;
    }
    if (!apiKey) return;
    const ids = await fetchAccountModels(env, row, apiKey);
    if (!ids.length) return;

    const matched = model === "auto"
      ? pickAutoModelForAccount(row.provider, ids)
      : ids.find((id) => id === model) ?? ids.find((id) => id.endsWith(`/${model}`));
    if (!matched) return;

    targets.push({
      account_id: row.account_id,
      provider: row.provider,
      secret_ref: row.secret_ref,
      upstream_model: matched,
      credential: row.iv && row.ciphertext ? { iv: row.iv, ciphertext: row.ciphertext } : null,
    });
  }));

  return targets.length ? targets.slice(0, 8) : null;
}
