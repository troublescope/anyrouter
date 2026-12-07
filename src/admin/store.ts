import type { AdminConfig, Combo, ProviderAccount } from "./contracts";
import type { EncryptedCredential } from "../credentials";
import { FIRECRAWL_SETTING_KEY, hasFirecrawlKey } from "../firecrawl";
import type { FirecrawlEnv } from "../firecrawl";
import { readProviderKeys } from "../storage";

type AccountRow = Omit<ProviderAccount, "enabled" | "credentialSource"> & {
  enabled: number;
  secret_ref: string;
  encrypted: number;
};

export const keyFields = `id, label, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt`;

export async function listAdminConfig(env: Env): Promise<AdminConfig> {
  const [accounts, combos, routes, keys, firecrawlConfigured] = await Promise.all([
    env.DB.prepare(`SELECT a.id, COALESCE(a.label, a.id) AS label, a.provider, a.enabled, a.secret_ref,
      k.account_id IS NOT NULL AS encrypted FROM provider_accounts a
      LEFT JOIN provider_credentials k ON k.account_id = a.id ORDER BY label, a.id`).all<AccountRow>(),
    env.DB.prepare("SELECT id, enabled FROM models ORDER BY id").all<{ id: string; enabled: number }>(),
    env.DB.prepare(`SELECT model_id, account_id AS accountId, upstream_model AS upstreamModel
      FROM model_routes ORDER BY model_id, priority`).all<Combo["routes"][number] & { model_id: string }>(),
    env.DB.prepare(`SELECT ${keyFields} FROM router_keys ORDER BY created_at DESC, id`).all<AdminConfig["keys"][number]>(),
    hasFirecrawlKey(env as FirecrawlEnv),
  ]);
  let legacy: ReadonlyMap<string, string> = new Map();
  try {
    legacy = readProviderKeys(env.PROVIDER_API_KEYS);
  } catch {
    // The console can configure encrypted credentials even if the optional legacy map is invalid.
  }
  const byModel = new Map<string, Combo>(combos.results.map(({ id, enabled }) => [id, { id, enabled: enabled === 1, routes: [] }]));
  for (const { model_id, accountId, upstreamModel } of routes.results) byModel.get(model_id)?.routes.push({ accountId, upstreamModel });
  return {
    accounts: accounts.results.map(({ id, label, provider, enabled, secret_ref, encrypted }) => ({
      id, label, provider, enabled: enabled === 1,
      credentialSource: encrypted ? "encrypted" : legacy.has(secret_ref) ? "worker-secret" : "missing",
    })),
    combos: [...byModel.values()],
    keys: keys.results,
    firecrawlConfigured,
  };
}

export function replaceGatewaySetting(db: D1Database, key: string, { iv, ciphertext }: EncryptedCredential) {
  return db.prepare(`INSERT INTO gateway_settings (key, iv, ciphertext, updated_at)
    VALUES (?, ?, ?, unixepoch())
    ON CONFLICT(key) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = unixepoch()`).bind(key, iv, ciphertext);
}

export const GATEWAY_FIRECRAWL_KEY = FIRECRAWL_SETTING_KEY;

export function replaceCredential(db: D1Database, id: string, { iv, ciphertext }: EncryptedCredential) {
  return db.prepare(`INSERT INTO provider_credentials (account_id, iv, ciphertext)
    SELECT id, ?, ? FROM provider_accounts WHERE id = ?
    ON CONFLICT(account_id) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext`).bind(iv, ciphertext, id);
}

export async function writeCombo(db: D1Database, id: string, combo: Omit<Combo, "id">, update: boolean): Promise<boolean> {
  const statements = update ? [
    db.prepare("UPDATE models SET enabled = ? WHERE id = ?").bind(Number(combo.enabled), id),
    db.prepare("DELETE FROM model_routes WHERE model_id = ?").bind(id),
  ] : [db.prepare("INSERT INTO models (id, enabled) VALUES (?, ?)").bind(id, Number(combo.enabled))];
  for (const [index, target] of combo.routes.entries()) {
    statements.push(db.prepare(`INSERT INTO model_routes (model_id, priority, account_id, upstream_model)
      SELECT id, ?, ?, ? FROM models WHERE id = ?`).bind(index + 1, target.accountId, target.upstreamModel, id));
  }
  // D1 batches are transactional; a failed insert must not erase the existing route order.
  const [saved] = await db.batch(statements);
  return !!saved?.meta.changes;
}
