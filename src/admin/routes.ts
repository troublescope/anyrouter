import { Hono } from "hono";
import type { ZodType } from "zod";
import { errorResponse } from "../api/errors";
import { BodyLimitError, readJson } from "../api/json";
import { parseProviderModelIds } from "../catalog";
import { decryptCredential, encryptCredential, generateRouterKey, hashRouterKey } from "../credentials";
import { FIRECRAWL_CREDENTIAL_ID } from "../firecrawl";
import { adapters } from "../providers";
import type { ProviderName } from "../providers/types";
import { readProviderKeys } from "../storage";
import { protectAdmin } from "./access";
import type { RouterKey } from "./contracts";
import { createAccountSchema, createComboSchema, createKeySchema, firecrawlKeySchema, freepiPollSchema, antigravityPollSchema, providerModelsSchema, updateAccountSchema, updateComboSchema } from "./schema";
import { discoverAntigravityAccount, exchangeAntigravityCode, buildAntigravityAuthUrl, ANTIGRAVITY_REDIRECT_URI } from "../antigravity-oauth";
import { GATEWAY_FIRECRAWL_KEY, keyFields, listAdminConfig, replaceCredential, replaceGatewaySetting, writeCombo } from "./store";

export const admin = new Hono<{ Bindings: Env }>();
const maxBodyBytes = 16 * 1024;

class AdminError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly param: string | null = null) {
    super(message);
  }
}

async function parseBody<T>(request: Request, schema: ZodType<T>): Promise<T> {
  let value: unknown;
  try {
    value = await readJson(request.body, maxBodyBytes);
  } catch (error) {
    if (error instanceof BodyLimitError) throw new AdminError(413, "body_too_large", "Maximum admin request body is 16 KiB");
    throw new AdminError(400, "invalid_json", "Expected a JSON request body");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AdminError(400, "invalid_request", "Check the submitted fields and try again", issue?.path.join(".") || null);
  }
  return result.data;
}

async function secureCredential(env: Env, id: string, apiKey: string) {
  try {
    return await encryptCredential(env.ADMIN_CREDENTIALS_KEY, id, apiKey);
  } catch {
    throw new AdminError(503, "encryption_not_configured", "The Worker needs a valid ADMIN_CREDENTIALS_KEY secret to store provider keys");
  }
}

function notFound(message: string) {
  return errorResponse(404, "not_found", message);
}

admin.use("*", protectAdmin);
admin.get("/", (c) => c.env.ADMIN_ASSETS.fetch("https://assets.local/index.html"));
admin.get("/assets/:file", (c) => {
  const file = c.req.param("file");
  if (!/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(file)) return notFound("Asset not found");
  return c.env.ADMIN_ASSETS.fetch(`https://assets.local/assets/${file}`);
});
admin.get("/api/config", async (c) => c.json(await listAdminConfig(c.env)));

admin.post("/api/accounts", async (c) => {
  const { label, provider, enabled, apiKey } = await parseBody(c.req.raw, createAccountSchema);
  if (!(provider in adapters)) throw new AdminError(400, "unknown_provider", `No adapter registered for provider '${provider}'`);
  const id = crypto.randomUUID();
  const db = c.env.DB;
  const credential = await secureCredential(c.env, id, apiKey);
  await db.batch([
    db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled) VALUES (?, ?, ?, ?, ?)")
      .bind(id, label, provider, id, Number(enabled)),
    replaceCredential(db, id, credential),
  ]);
  return c.json({ id }, 201);
});

admin.patch("/api/accounts/:id", async (c) => {
  const id = c.req.param("id");
  const { label, enabled, apiKey } = await parseBody(c.req.raw, updateAccountSchema);
  const db = c.env.DB;
  const statements = [db.prepare(`UPDATE provider_accounts SET label = COALESCE(?, label), enabled = COALESCE(?, enabled)
    WHERE id = ?`).bind(label ?? null, enabled === undefined ? null : Number(enabled), id)];
  if (apiKey) statements.push(replaceCredential(db, id, await secureCredential(c.env, id, apiKey)));
  const [updated] = await db.batch(statements);
  return updated?.meta.changes ? c.json({ id }) : notFound("Provider account not found");
});

admin.delete("/api/accounts/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const removed = await db.prepare(`DELETE FROM provider_accounts WHERE id = ? AND NOT EXISTS (
    SELECT 1 FROM model_routes WHERE account_id = ?
  )`).bind(id, id).run();
  if (removed.meta.changes) return c.body(null, 204);
  const exists = await db.prepare("SELECT id FROM provider_accounts WHERE id = ?").bind(id).first<string>("id");
  return exists ? errorResponse(409, "account_in_use", "Remove this account from its combos before deleting it")
    : notFound("Provider account not found");
});

admin.post("/api/combos", async (c) => {
  const { id, ...combo } = await parseBody(c.req.raw, createComboSchema);
  await writeCombo(c.env.DB, id, combo, false);
  return c.json({ id }, 201);
});

admin.put("/api/combos/:id", async (c) => {
  const id = c.req.param("id");
  const combo = await parseBody(c.req.raw, updateComboSchema);
  const saved = await writeCombo(c.env.DB, id, combo, true);
  return saved ? c.json({ id }) : notFound("Model combo not found");
});

admin.delete("/api/combos/:id", async (c) => {
  const removed = await c.env.DB.prepare("DELETE FROM models WHERE id = ?").bind(c.req.param("id")).run();
  return removed.meta.changes ? c.body(null, 204) : notFound("Model combo not found");
});

admin.post("/api/keys", async (c) => {
  const { label, expiresInDays } = await parseBody(c.req.raw, createKeySchema);
  const secret = generateRouterKey();
  const hash = await hashRouterKey(secret);
  const expiresAt = expiresInDays ? Math.floor(Date.now() / 1000) + expiresInDays * 86400 : null;
  const key = await c.env.DB.prepare(`INSERT INTO router_keys (id, label, key_hash, expires_at) VALUES (?, ?, ?, ?)
    RETURNING ${keyFields}`).bind(crypto.randomUUID(), label, hash, expiresAt).first<RouterKey>();
  if (!key) throw new Error("Key insert returned no row");
  return c.json({ key, secret }, 201);
});

admin.delete("/api/keys/:id", async (c) => {
  const revoked = await c.env.DB.prepare("UPDATE router_keys SET revoked_at = COALESCE(revoked_at, unixepoch()) WHERE id = ?")
    .bind(c.req.param("id")).run();
  return revoked.meta.changes ? c.body(null, 204) : notFound("Router key not found");
});

const FREEPI_AUTH_URL = "https://api.freepi.ai";

admin.post("/api/freepi/device", async () => {
  let res: Response;
  try {
    res = await fetch(`${FREEPI_AUTH_URL}/auth/github/device`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ poll_secret: true }),
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdminError(502, "freepi_upstream_error", `Could not reach FreePi: ${error instanceof Error ? error.message : "network error"}`);
  }
  if (!res.ok) throw new AdminError(502, "freepi_upstream_error", `FreePi device auth failed (${res.status})`);
  const device = await res.json<{
    session_id?: string; user_code?: string; verification_uri?: string; interval?: number; expires_in?: number; poll_secret?: string;
  }>();
  if (!device.session_id || !device.user_code || !device.verification_uri) {
    throw new AdminError(502, "freepi_upstream_error", "FreePi returned an incomplete device session");
  }
  let consent: Response;
  try {
    consent = await fetch(`${FREEPI_AUTH_URL}/auth/consent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: device.session_id, consent_version: "4" }),
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdminError(502, "freepi_upstream_error", `FreePi consent request failed: ${error instanceof Error ? error.message : "network error"}`);
  }
  if (!consent.ok) throw new AdminError(502, "freepi_upstream_error", `FreePi consent failed (${consent.status})`);
  return Response.json({
    sessionId: device.session_id,
    userCode: device.user_code,
    verificationUri: device.verification_uri,
    interval: typeof device.interval === "number" && Number.isFinite(device.interval) ? Math.max(1, device.interval) : 5,
    expiresIn: typeof device.expires_in === "number" && Number.isFinite(device.expires_in) ? device.expires_in : 600,
    ...(device.poll_secret ? { pollSecret: device.poll_secret } : {}),
  });
});

admin.post("/api/freepi/poll", async (c) => {
  const { sessionId, pollSecret, accountId, label, enabled } = await parseBody(c.req.raw, freepiPollSchema);
  let res: Response;
  try {
    res = await fetch(`${FREEPI_AUTH_URL}/auth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, ...(pollSecret ? { poll_secret: pollSecret } : {}) }),
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdminError(502, "freepi_upstream_error", `Could not reach FreePi token endpoint: ${error instanceof Error ? error.message : "network error"}`);
  }
  type FreePiTokenResponse = { token?: string; status?: string; error?: string; interval?: number };
  const data = await res.json<FreePiTokenResponse>().catch((): FreePiTokenResponse => ({}));
  const status = data?.error ?? data?.status;
  if (res.ok && typeof data?.token === "string" && data.token.length > 0) {
    const db = c.env.DB;
    if (accountId) {
      const credential = await secureCredential(c.env, accountId, data.token);
      const [updated] = await db.batch([
        db.prepare("UPDATE provider_accounts SET label = ?, enabled = ? WHERE id = ? AND provider = 'freepi'")
          .bind(label, Number(enabled), accountId),
        replaceCredential(db, accountId, credential),
      ]);
      if (!updated?.meta.changes) return notFound("FreePi provider account not found");
      return c.json({ status: "complete", accountId });
    }
    const id = crypto.randomUUID();
    const credential = await secureCredential(c.env, id, data.token);
    await db.batch([
      db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled) VALUES (?, ?, 'freepi', ?, ?)")
        .bind(id, label, id, Number(enabled)),
      replaceCredential(db, id, credential),
    ]);
    return c.json({ status: "complete", accountId: id }, 201);
  }
  if (status === "slow_down" || res.status === 429) {
    return c.json({ status: "slow_down", ...(typeof data?.interval === "number" ? { interval: data.interval } : {}) });
  }
  if (status === "access_denied" || status === "expired_token") {
    return errorResponse(400, "freepi_auth_failed", `FreePi GitHub login failed: ${status}`);
  }
  if (!res.ok && status !== "authorization_pending" && status !== "pending") {
    return errorResponse(502, "freepi_upstream_error", `FreePi token request failed (${res.status})`);
  }
  return c.json({ status: "pending" });
});

admin.get("/api/antigravity/login", async (c) => {
  return c.redirect(buildAntigravityAuthUrl(ANTIGRAVITY_REDIRECT_URI, crypto.randomUUID()));
});

admin.post("/api/antigravity/poll", async (c) => {
  const { code, accountId, label, enabled } = await parseBody(c.req.raw, antigravityPollSchema);
  let tokens;
  try {
    tokens = await exchangeAntigravityCode(code, ANTIGRAVITY_REDIRECT_URI);
  } catch (error) {
    throw new AdminError(502, "antigravity_upstream_error", `Could not exchange Antigravity code: ${error instanceof Error ? error.message : "network error"}`);
  }
  const discovered: { email?: string; projectId?: string } = await discoverAntigravityAccount(tokens.accessToken).catch(() => ({}));
  const bundle = JSON.stringify({
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(discovered.projectId ? { projectId: discovered.projectId } : {}),
    ...(discovered.email ? { email: discovered.email } : {}),
  });
  const finalLabel = discovered.email && label === "Antigravity" ? discovered.email : label;
  const db = c.env.DB;
  if (accountId) {
    const credential = await secureCredential(c.env, accountId, bundle);
    const [updated] = await db.batch([
      db.prepare("UPDATE provider_accounts SET label = ?, enabled = ? WHERE id = ? AND provider = 'antigravity'")
        .bind(finalLabel, Number(enabled), accountId),
      replaceCredential(db, accountId, credential),
    ]);
    if (!updated?.meta.changes) return notFound("Antigravity provider account not found");
    return c.json({ status: "complete", accountId });
  }
  const id = crypto.randomUUID();
  const credential = await secureCredential(c.env, id, bundle);
  await db.batch([
    db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled) VALUES (?, ?, 'antigravity', ?, ?)")
      .bind(id, finalLabel, id, Number(enabled)),
    replaceCredential(db, id, credential),
  ]);
  return c.json({ status: "complete", accountId: id }, 201);
});

admin.put("/api/settings/firecrawl", async (c) => {
  const { apiKey } = await parseBody(c.req.raw, firecrawlKeySchema);
  const credential = await secureCredential(c.env, FIRECRAWL_CREDENTIAL_ID, apiKey);
  await replaceGatewaySetting(c.env.DB, GATEWAY_FIRECRAWL_KEY, credential).run();
  return c.json({ configured: true });
});

admin.delete("/api/settings/firecrawl", async (c) => {
  await c.env.DB.prepare("DELETE FROM gateway_settings WHERE key = ?").bind(GATEWAY_FIRECRAWL_KEY).run();
  return c.body(null, 204);
});

admin.post("/api/accounts/:id/reset-cooldown", async (c) => {
  const id = c.req.param("id");
  const exists = await c.env.DB.prepare("SELECT id FROM provider_accounts WHERE id = ?").bind(id).first<string>("id");
  if (!exists) return notFound("Provider account not found");
  await c.env.ACCOUNT_COOLDOWN.getByName(id).clearCooldown();
  return c.json({ ok: true });
});

async function loadAccountRow(c: { env: Env; req: { param: (name: string) => string } }) {
  const id = c.req.param("id");
  return { id, row: await c.env.DB.prepare(`SELECT a.id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a LEFT JOIN provider_credentials k ON k.account_id = a.id WHERE a.id = ?`)
    .bind(id).first<{ id: string; provider: ProviderName; secret_ref: string; iv: string | null; ciphertext: string | null }>() };
}

async function loadAccountKey(env: Env, id: string, row: { secret_ref: string; iv: string | null; ciphertext: string | null }): Promise<string | undefined> {
  if (row.iv && row.ciphertext) {
    try { return await decryptCredential(env.ADMIN_CREDENTIALS_KEY, id, { iv: row.iv, ciphertext: row.ciphertext }); } catch { return undefined; }
  }
  try { return readProviderKeys(env.PROVIDER_API_KEYS).get(row.secret_ref); } catch { return undefined; }
}

admin.get("/api/accounts/:id/models", async (c) => {
  const { id, row } = await loadAccountRow(c);
  if (!row) return notFound("Provider account not found");
  const { results: saved } = await c.env.DB.prepare("SELECT model_id, enabled FROM provider_models WHERE account_id = ? ORDER BY model_id")
    .bind(id).all<{ model_id: string; enabled: number }>();
  const savedMap = new Map(saved.map((r) => [r.model_id, r.enabled === 1]));
  const configured = saved.length > 0;

  let catalog: string[] = [];
  let catalogOk = false;
  const adapter = adapters[row.provider];
  const apiKey = await loadAccountKey(c.env, id, row);
  if (adapter?.models && apiKey) {
    try {
      const { url, headers } = await adapter.models(apiKey);
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000), redirect: "follow" });
      if (res.ok) {
        catalog = parseProviderModelIds(await res.json().catch(() => ({})));
        catalogOk = true;
      }
    } catch { /* catalog unavailable: saved selection still returned */ }
  }
  const models = [
    ...catalog.map((modelId) => ({ id: modelId, enabled: configured ? savedMap.get(modelId) ?? false : true, custom: false })),
    ...saved.filter((r) => !catalog.includes(r.model_id)).map((r) => ({ id: r.model_id, enabled: r.enabled === 1, custom: true })),
  ];
  return c.json({ models, configured, catalogOk });
});

admin.put("/api/accounts/:id/models", async (c) => {
  const id = c.req.param("id");
  const { models } = await parseBody(c.req.raw, providerModelsSchema);
  const exists = await c.env.DB.prepare("SELECT id FROM provider_accounts WHERE id = ?").bind(id).first<string>("id");
  if (!exists) return notFound("Provider account not found");
  const unique = [...new Map(models.map((m) => [m.id, m.enabled])).entries()];
  const statements = [c.env.DB.prepare("DELETE FROM provider_models WHERE account_id = ?").bind(id)];
  for (const [modelId, enabled] of unique) {
    statements.push(c.env.DB.prepare("INSERT INTO provider_models (account_id, model_id, enabled) VALUES (?, ?, ?)")
      .bind(id, modelId, Number(enabled)));
  }
  await c.env.DB.batch(statements);
  return c.json({ ok: true, count: unique.length, enabledCount: unique.filter(([, e]) => e).length });
});

admin.post("/api/accounts/:id/test", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(`SELECT a.id, a.provider, a.secret_ref, k.iv, k.ciphertext
    FROM provider_accounts a LEFT JOIN provider_credentials k ON k.account_id = a.id WHERE a.id = ?`)
    .bind(id).first<{ id: string; provider: ProviderName; secret_ref: string; iv: string | null; ciphertext: string | null }>();
  if (!row) return notFound("Provider account not found");

  let apiKey: string | undefined;
  if (row.iv && row.ciphertext) {
    apiKey = await decryptCredential(c.env.ADMIN_CREDENTIALS_KEY, id, { iv: row.iv, ciphertext: row.ciphertext });
  } else {
    try { apiKey = readProviderKeys(c.env.PROVIDER_API_KEYS).get(row.secret_ref); } catch {}
  }
  if (!apiKey) return errorResponse(400, "missing_key", "No API key is configured for this account");

  const adapter = adapters[row.provider];
  if (!adapter?.models) return c.json({ ok: true, status: 200, latencyMs: 0, modelCount: 0 });
  const { url, headers } = await adapter.models(apiKey);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000), redirect: "follow" });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) return c.json({ ok: false, status: res.status, latencyMs, modelCount: 0, error: `HTTP ${res.status}` });
    const ids = parseProviderModelIds(await res.json().catch(() => ({})));
    return c.json({ ok: true, status: res.status, latencyMs, modelCount: ids.length });
  } catch (error) {
    return c.json({
      ok: false,
      status: 502,
      latencyMs: Date.now() - startedAt,
      modelCount: 0,
      error: error instanceof Error ? error.message : "Connection failed",
    });
  }
});

admin.onError((error) => {
  if (error instanceof AdminError) return errorResponse(error.status, error.code, error.message, { param: error.param });
  if (error.message.includes("UNIQUE constraint failed")) return errorResponse(409, "conflict", "That alias or target already exists");
  if (error.message.includes("FOREIGN KEY constraint failed")) return errorResponse(409, "stale_account", "A referenced account no longer exists. Reload the configuration and try again");
  console.error(JSON.stringify({ message: "admin_request_failed", detail: error.message }));
  return errorResponse(500, "internal_error", `Unable to save or load the admin configuration: ${error.message}`);
});
