import { counted, operationCounts } from '../operations';
import { Hono } from "hono";
import { z, type ZodType } from "zod";
import { ROUTING_OBJECT, STREAM_OBJECT } from "../account-cooldown";
import { errorResponse } from "../api/errors";
import { guardRouterHop, routedProviderHeaders, type RouterHop } from "../api/hop";
import { BodyLimitError, readJson, readText } from "../api/json";
import { invalidateAccountModelCache, parseProviderModelIds, parseProviderModelMeta } from "../catalog";
import { decryptCredential, encryptCredential, generateRouterKey, hashRouterKey } from "../credentials";
import { FIRECRAWL_CREDENTIAL_ID, readStoredFirecrawlKeys, type FirecrawlEnv } from "../firecrawl";
import { adapters, providerNames } from "../providers";
import { customPrefix, parseEndpoint } from "../custom-models";
import { FREEPI_CLI_VERSION } from "../providers/freepi";
import { customProviderAdapter, decryptCustomHeaders, findCustomModel, publicCustomProvider, readCustomProvider, validateCustomBaseUrl, type StoredCustomProvider } from "../providers/custom";
import { executeProvider } from "../providers/execute";
import { accountAdapter } from '../providers/compatibility';
import { chatSchema } from '../api/chat-schema';
import { responsesSchema, responsesToChat } from '../api/responses';
import { selectableApiProviders } from './contracts';
import { checkPayloadError, isRecord, UpstreamError, type ProviderName } from "../providers/types";
import { createProxyTransport } from "../net/proxy";
import { parseProxyUrl, readProxyConfig, type ProxyConfig } from "../net/proxy-config";
import { traffic } from "./traffic";
import { costQuery, costStats, manualPrice, priceKey } from './costs';
import { syncPrices } from '../pricing';
import type { ModelPrice } from './contracts';
import { cloudflareSocketDial } from "../net/socket-dial";
import { resolveTargetProxy } from "../net/target-proxy";
import { invalidateProviderCredentialCaches, readProviderKeys } from "../storage";
import { redact, redactUpstreamError } from "../redact";
import { invalidateRoutingHealth } from "../routing-health";
import { readTokenSaverSettings, writeTokenSaverSettings } from "../token-saver";
import { protectAdmin } from "./access";
import { DEFAULT_ANTHROPIC_VERSION, DEFAULT_CUSTOM_TIMEOUT_MS, isCustomProviderType, MAX_CUSTOM_MODELS, type CustomProviderSettings, type CustomProviderType, type RouterKey } from "./contracts";
import {
  antigravityPollSchema, createAccountSchema, createComboSchema, createCustomProviderSchema, createKeySchema,
  customModelSchema, fetchCustomModelsSchema, firecrawlKeySchema, freepiPollSchema, providerModelsSchema,
  tokenSaverSettingsSchema, updateAccountSchema, updateComboSchema, updateCustomProviderSchema, updateKeySchema,
} from "./schema";
import { discoverAntigravityAccount, exchangeAntigravityCode, buildAntigravityAuthUrl, createPkcePair, ANTIGRAVITY_REDIRECT_URI } from "../antigravity-oauth";
import { GATEWAY_FIRECRAWL_KEY, keyFields, listAdminConfig, replaceCredential, replaceGatewaySetting, toRouterKey, writeCombo, type RouterKeyRow } from "./store";

export const admin = new Hono<{ Bindings: Env; Variables: { routerHop: RouterHop } }>();
const maxBodyBytes = 16 * 1024;
const maxModelsBodyBytes = 256 * 1024;

class AdminError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly param: string | null = null) {
    super(message);
  }
}

async function parseBody<T>(request: Request, schema: ZodType<T>, limitBytes = maxBodyBytes, largeBodyAllowed?: (value: unknown) => boolean): Promise<T> {
  let value: unknown;
  try {
    const text = await readText(request.body, limitBytes);
    value = JSON.parse(text);
    if (largeBodyAllowed && !largeBodyAllowed(value)) {
      limitBytes = maxBodyBytes;
      if (new TextEncoder().encode(text).byteLength > limitBytes) throw new BodyLimitError();
    }
  } catch (error) {
    if (error instanceof BodyLimitError) {
      throw new AdminError(413, "body_too_large", `Maximum admin request body is ${Math.round(limitBytes / 1024)} KiB`);
    }
    throw new AdminError(400, "invalid_json", "Expected a JSON request body");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AdminError(400, "invalid_request", "Check the submitted fields and try again", issue?.path.join(".") || null);
  }
  return result.data;
}

/**
 * Persist (or clear) an account's proxy URL. `undefined` leaves the stored
 * value untouched; "" clears it. The URL is validated against the proxy
 * parser and stored as an AES-GCM envelope — it is never returned by any
 * admin read, mirroring provider API keys.
 */
function assertValidProxyUrl(proxyUrl: string | undefined): void {
  if (proxyUrl === undefined || proxyUrl === "") return;
  try {
    parseProxyUrl(proxyUrl);
  } catch (error) {
    throw new AdminError(400, "invalid_proxy_url", error instanceof Error ? error.message : "Invalid proxy URL");
  }
}

async function applyProxyUpdate(env: Env, accountId: string, proxyUrl: string | undefined): Promise<void> {
  if (proxyUrl === undefined) return;
  if (proxyUrl === "") {
    await env.DB.prepare("UPDATE provider_accounts SET proxy_url = NULL WHERE id = ?").bind(accountId).run();
    return;
  }
  assertValidProxyUrl(proxyUrl);
  let encrypted: Awaited<ReturnType<typeof encryptCredential>>;
  try {
    encrypted = await encryptCredential(env.ADMIN_CREDENTIALS_KEY, `${accountId}:proxy`, proxyUrl);
  } catch {
    throw new AdminError(503, "encryption_not_configured", "The Worker needs a valid ADMIN_CREDENTIALS_KEY secret to store proxy URLs");
  }
  await env.DB.prepare("UPDATE provider_accounts SET proxy_url = ? WHERE id = ?")
    .bind(JSON.stringify(encrypted), accountId).run();
}

/** The account's effective proxy (stored value over env layers), for test requests. */
async function resolveAccountProxy(env: Env, row: { id: string; secret_ref: string; proxy_url: string | null }): Promise<ProxyConfig | null> {
  let proxies: ReturnType<typeof readProxyConfig> | null = null;
  try {
    proxies = readProxyConfig(env);
  } catch {
    proxies = null;
  }
  return resolveTargetProxy(env, { account_id: row.id, secret_ref: row.secret_ref, proxy: row.proxy_url }, proxies);
}

async function secureCredential(env: Env, id: string, apiKey: string) {
  try {
    return await encryptCredential(env.ADMIN_CREDENTIALS_KEY, id, apiKey);
  } catch {
    throw new AdminError(503, "encryption_not_configured", "The Worker needs a valid ADMIN_CREDENTIALS_KEY secret to store provider keys");
  }
}

function resolveCustomSettings(type: CustomProviderType, input: Partial<CustomProviderSettings>, origin: string, previous?: CustomProviderSettings | null): CustomProviderSettings {
  let base_url: string;
  try { base_url = validateCustomBaseUrl(input.base_url ?? previous?.base_url ?? "", origin); }
  catch (error) {
    throw new AdminError(400, "invalid_base_url", error instanceof UpstreamError ? error.message : "Invalid provider URL", "base_url");
  }
  const anthropic = type === "anthropic-compatible";
  const prefix = (input.prefix ?? previous?.prefix) || undefined;
  if (prefix && (providerNames.includes(prefix) || prefix === "auto" || (["oa", "cl"].includes(prefix) && prefix !== customPrefix(type)))) {
    throw new AdminError(400, "invalid_prefix", "This prefix is reserved. Choose another prefix.", "prefix");
  }
  const endpoint = input.base_url && base_url !== previous?.base_url ? parseEndpoint(base_url, type) : { base: base_url, api: undefined };
  if (!endpoint) throw new AdminError(400, "invalid_base_url", "Select the provider type that matches this endpoint", "base_url");
  if (anthropic && input.upstreamApiType !== undefined) {
    throw new AdminError(400, "invalid_request", "Only OpenAI-compatible providers support API selection", "upstreamApiType");
  }
  if (!anthropic && input.anthropic_version !== undefined) {
    throw new AdminError(400, "invalid_request", "anthropic_version is only supported for Anthropic-compatible providers", "anthropic_version");
  }
  return {
    prefix,
    base_url: endpoint.base,
    upstreamApiType: endpoint.api ?? input.upstreamApiType ?? previous?.upstreamApiType,
    auth_style: input.auth_style ?? previous?.auth_style ?? (anthropic ? "x-api-key" : "bearer"),
    ...(anthropic ? { anthropic_version: input.anthropic_version ?? previous?.anthropic_version ?? DEFAULT_ANTHROPIC_VERSION } : {}),
    request_timeout_ms: input.request_timeout_ms ?? previous?.request_timeout_ms ?? DEFAULT_CUSTOM_TIMEOUT_MS,
    models_source: input.models_source ?? previous?.models_source ?? "manual",
    models: input.models ?? previous?.models ?? [],
  };
}

async function storeCustomSettings(env: Env, id: string, settings: CustomProviderSettings, headers?: Record<string, string>, previous?: StoredCustomProvider | null) {
  const extra_headers = headers === undefined ? previous?.extra_headers
    : Object.keys(headers).length ? await secureCredential(env, `${id}:headers`, JSON.stringify(headers)) : undefined;
  return JSON.stringify({ ...settings, extra_headers } satisfies StoredCustomProvider);
}

function invalidateProviderAccountConfig(env: Env, provider: string, id: string): Promise<void> {
  invalidateRoutingHealth(env);
  invalidateProviderCredentialCaches();
  return invalidateAccountModelCache(env, provider, id);
}

async function clearRoutingAccount(env: Env, id: string, credentialsOnly = false): Promise<void> {
  await counted('routingRpc',env.ACCOUNT_COOLDOWN.getByName(ROUTING_OBJECT).clearAccount(id, credentialsOnly));
  invalidateRoutingHealth(env);
}

function afterCredentialUpdate(env: Env, id: string): Promise<void> {
  return clearRoutingAccount(env, id).catch(() => {
    console.warn(JSON.stringify({ message: "routing_reset_after_credential_update_failed", account_id: id }));
  });
}

function notFound(message: string) {
  return errorResponse(404, "not_found", message);
}

admin.use("*", protectAdmin);
admin.use("/api/*", guardRouterHop);
admin.get("/", (c) => c.env.ADMIN_ASSETS.fetch("https://assets.local/index.html"));
admin.get("/favicon.svg", (c) => c.env.ADMIN_ASSETS.fetch("https://assets.local/favicon.svg"));
admin.get("/favicon-32.png", (c) => c.env.ADMIN_ASSETS.fetch("https://assets.local/favicon-32.png"));
admin.get("/apple-touch-icon.png", (c) => c.env.ADMIN_ASSETS.fetch("https://assets.local/apple-touch-icon.png"));
admin.get("/assets/:file", (c) => {
  const file = c.req.param("file");
  if (!/^[A-Za-z0-9_-]+\.(?:js|css|woff2|bin)$/.test(file)) return notFound("Asset not found");
  return c.env.ADMIN_ASSETS.fetch(`https://assets.local/assets/${file}`);
});
admin.get('/api/operations', c=>c.json(operationCounts()));
admin.get('/api/costs', async c => {
  const query = costQuery.safeParse(c.req.query());
  if (!query.success) throw new AdminError(400, 'invalid_request', 'Check the date range and filters');
  return c.json(await costStats(c.env.DB, query.data));
});
admin.get('/api/pricing', async c => {
  const rows = await c.env.DB.prepare(`SELECT * FROM model_pricing ORDER BY model_id,provider,is_override DESC,source`).all<ModelPrice>();
  return c.json(rows.results);
});
admin.put('/api/pricing', async c => {
  const p = await parseBody(c.req.raw, manualPrice);
  await c.env.DB.prepare(`INSERT INTO model_pricing
    (model_id,provider,input_per_m,output_per_m,cache_read_per_m,cache_write_per_m,source,is_override)
    VALUES (?,?,?,?,?,?,'manual',1) ON CONFLICT(model_id,provider,source) DO UPDATE SET
    input_per_m=excluded.input_per_m,output_per_m=excluded.output_per_m,cache_read_per_m=excluded.cache_read_per_m,
    cache_write_per_m=excluded.cache_write_per_m,is_override=1,updated_at=unixepoch()`)
    .bind(p.model_id,p.provider,p.input_per_m,p.output_per_m,p.cache_read_per_m,p.cache_write_per_m).run();
  return c.body(null, 204);
});
admin.delete('/api/pricing', async c => {
  const query = priceKey.safeParse(c.req.query());
  if (!query.success) throw new AdminError(400, 'invalid_request', 'Check the model and provider');
  await c.env.DB.prepare("DELETE FROM model_pricing WHERE model_id=? AND provider=? AND source='manual'")
    .bind(query.data.model_id,query.data.provider).run();
  return c.body(null, 204);
});
admin.post('/api/pricing/sync', async c => c.json(await syncPrices(c.env.DB, true)));
admin.get("/api/traffic", async (c) => {
  const range = c.req.query("range") ?? "1h";
  if (range !== "1h" && range !== "24h" && range !== "7d") return errorResponse(400, "invalid_request", "Invalid traffic range");
  const [data, streams] = await Promise.all([
    traffic(c.env.DB, range, Number(c.req.header("X-Traffic-Cursor"))),
    Promise.resolve(counted('streamRpc',c.env.ACCOUNT_COOLDOWN.getByName(STREAM_OBJECT).openStreams())).catch(() => []),
  ]);
  return c.json({ ...data, streams });
});
admin.get("/api/config", async (c) => {
  try {
    return c.json(await listAdminConfig(c.env, {
      refreshModels: c.req.query("refresh") === "1", routerHop: c.var.routerHop,
    }));
  } catch {
    return errorResponse(503, "config_unavailable", "Admin configuration could not be loaded; try again shortly");
  }
});

admin.get("/api/settings/token-saver", async (c) => c.json(await readTokenSaverSettings(c.env.DB, true)));
admin.put("/api/settings/token-saver", async (c) => {
  const settings = await parseBody(c.req.raw, tokenSaverSettingsSchema);
  await writeTokenSaverSettings(c.env.DB, settings);
  return c.json(settings);
});

async function checkAccountPrefix(db: D1Database, provider: string, prefix?: string) {
  if (!prefix || prefix === provider) return;
  const custom = isCustomProviderType(provider);
  if (!custom && (providerNames.includes(prefix) || ["auto", "oa", "cl"].includes(prefix))) {
    throw new AdminError(400, "invalid_prefix", "This prefix is reserved. Choose another prefix.", "prefix");
  }
  const conflict = await db.prepare(`SELECT 1 FROM provider_accounts WHERE provider != ? AND
    (model_prefix = ? OR (? = 0 AND json_extract(custom_config, '$.prefix') = ?)) LIMIT 1`)
    .bind(provider, prefix, Number(custom), prefix).first();
  if (conflict) throw new AdminError(409, "prefix_in_use", "Another provider uses this prefix.", "prefix");
}

const accountCreateSchema = z.union([createAccountSchema, createCustomProviderSchema]);
admin.post("/api/accounts", async (c) => {
  const body = await parseBody(c.req.raw, accountCreateSchema, maxModelsBodyBytes, (value) =>
    isRecord(value) && typeof value.type === "string" && isCustomProviderType(value.type));
  const id = crypto.randomUUID();
  const { enabled = true, apiKey, proxyUrl } = body;
  assertValidProxyUrl(proxyUrl);
  let provider: ProviderName, label: string, config: string | null = null;
  if ("type" in body) {
    provider = body.type;
    label = body.name;
    const settings = resolveCustomSettings(body.type, body, c.var.routerHop.origin);
    config = await storeCustomSettings(c.env, id, settings, body.extra_headers);
  } else {
    ({ provider, label } = body);
    if (!Object.hasOwn(adapters, provider)) throw new AdminError(400, "unknown_provider", `No built-in adapter registered for '${provider}'`);
  }
  const db = c.env.DB;
  await checkAccountPrefix(db, provider, body.prefix);
  if (!config && body.upstreamApiType && !selectableApiProviders.includes(provider)) throw new AdminError(400, 'invalid_api_type', 'This provider uses a fixed API');
  const credential = await secureCredential(c.env, id, apiKey);
  await db.batch([
    db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled, custom_config, model_prefix, upstream_api_type, strip_unsupported) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, label, provider, id, Number(enabled), config, config ? null : body.prefix || null, config ? null : body.upstreamApiType ?? null, Number(!!body.stripUnsupportedParameters)),
    replaceCredential(db, id, credential),
  ]);
  await applyProxyUpdate(c.env, id, proxyUrl);
  invalidateProviderCredentialCaches();
  return c.json({ id }, 201);
});

admin.get("/api/accounts/:id", async (c) => {
  const { row } = await loadAccountRow(c);
  if (!row) return notFound("Provider account not found");
  const custom = readCustomProvider(row.custom_config);
  return c.json({ id: row.id, name: row.label ?? row.id, type: row.provider, enabled: row.enabled === 1,
    hasProxy: row.proxy_url !== null,
    upstreamApiType: row.upstream_api_type ?? undefined, stripUnsupportedParameters: row.strip_unsupported === 1 || undefined,
    ...(custom ? publicCustomProvider(custom) : { prefix: row.model_prefix ?? undefined }) });
});

admin.patch("/api/accounts/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const existing = await db.prepare("SELECT provider, custom_config FROM provider_accounts WHERE id = ?").bind(id)
    .first<{ provider: string; custom_config: string | null }>();
  if (!existing) return notFound("Provider account not found");
  const { provider } = existing;
  const custom = isCustomProviderType(provider);
  let changes: z.infer<typeof updateAccountSchema>;
  let config: string | null = null;
  if (custom) {
    const body = await parseBody(c.req.raw, updateCustomProviderSchema, maxModelsBodyBytes);
    const previous = readCustomProvider(existing.custom_config);
    const settings = resolveCustomSettings(provider, body, c.var.routerHop.origin, previous);
    config = await storeCustomSettings(c.env, id, settings, body.extra_headers, previous);
    changes = { ...body, label: body.name };
  } else {
    changes = await parseBody(c.req.raw, updateAccountSchema);
    if (changes.upstreamApiType && !selectableApiProviders.includes(provider)) throw new AdminError(400, 'invalid_api_type', 'This provider uses a fixed API');
  }
  const { label, enabled, apiKey, proxyUrl } = changes;
  await checkAccountPrefix(db, provider, changes.prefix);
  assertValidProxyUrl(proxyUrl);
  const statements = [db.prepare(`UPDATE provider_accounts SET label = COALESCE(?, label), enabled = COALESCE(?, enabled),
    model_prefix = NULLIF(COALESCE(?, model_prefix), ''), custom_config = COALESCE(?, custom_config),
    upstream_api_type = COALESCE(?, upstream_api_type), strip_unsupported = COALESCE(?, strip_unsupported) WHERE id = ?`)
    .bind(label ?? null, enabled === undefined ? null : Number(enabled), custom ? null : changes.prefix ?? null, config,
      custom ? null : changes.upstreamApiType ?? null, changes.stripUnsupportedParameters === undefined ? null : Number(changes.stripUnsupportedParameters), id)];
  if (apiKey) statements.push(replaceCredential(db, id, await secureCredential(c.env, id, apiKey)));
  const [updated] = await db.batch(statements);
  if (updated?.meta.changes) {
    await applyProxyUpdate(c.env, id, proxyUrl);
    await invalidateProviderAccountConfig(c.env, existing.provider, id);
    if (apiKey || custom) await afterCredentialUpdate(c.env, id);
    return c.json({ id });
  }
  return notFound("Provider account not found");
});

admin.delete("/api/accounts/:id", async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const existing = await db.prepare("SELECT provider FROM provider_accounts WHERE id = ?").bind(id).first<{ provider: string }>();
  if (!existing) return notFound("Provider account not found");
  const removed = await db.prepare(`DELETE FROM provider_accounts WHERE id = ? AND NOT EXISTS (
    SELECT 1 FROM model_routes WHERE account_id = ?
  )`).bind(id, id).run();
  if (removed.meta.changes) {
    await invalidateProviderAccountConfig(c.env, existing.provider, id);
    return c.body(null, 204);
  }
  return errorResponse(409, "account_in_use", "Remove this account from its combos before deleting it");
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
  const { label, expiresInDays, allowedModels } = await parseBody(c.req.raw, createKeySchema);
  const secret = generateRouterKey();
  const hash = await hashRouterKey(secret);
  const expiresAt = expiresInDays ? Math.floor(Date.now() / 1000) + expiresInDays * 86400 : null;
  const row = await c.env.DB.prepare(`INSERT INTO router_keys (id, label, key_hash, expires_at, allowed_models) VALUES (?, ?, ?, ?, ?)
    RETURNING ${keyFields}`).bind(crypto.randomUUID(), label, hash, expiresAt, allowedModels ? JSON.stringify(allowedModels) : null).first<RouterKeyRow>();
  if (!row) throw new Error("Key insert returned no row");
  return c.json({ key: toRouterKey(row), secret }, 201);
});

admin.post("/api/keys/clear-revoked", async (c) => {
  // Hard-deletes every revoked key. usage_logs.router_key_id is ON DELETE
  // SET NULL, so historical usage rows survive with the reference cleared.
  const cleared = await c.env.DB.prepare("DELETE FROM router_keys WHERE revoked_at IS NOT NULL").run();
  return c.json({ deleted: cleared.meta.changes ?? 0 });
});

admin.put('/api/keys/:id/budget', async c => {
  const limit = z.number().positive().max(1e9).nullable();
  const body = await parseBody(c.req.raw, z.strictObject({
    dailyUsd: limit, monthlyUsd: limit, budgetAction: z.enum(['warn','block']),
  }));
  const result = await c.env.DB.prepare(`UPDATE router_keys SET daily_usd=?,monthly_usd=?,budget_action=?
    WHERE id=? AND revoked_at IS NULL`).bind(body.dailyUsd, body.monthlyUsd, body.budgetAction, c.req.param('id')).run();
  if (!result.meta.changes) return notFound('Router key not found');
  return c.body(null, 204);
});

admin.patch("/api/keys/:id", async (c) => {
  const { allowedModels } = await parseBody(c.req.raw, updateKeySchema);
  const row = await c.env.DB.prepare(`UPDATE router_keys SET allowed_models = ? WHERE id = ? AND revoked_at IS NULL
    RETURNING ${keyFields}`).bind(allowedModels === null ? null : JSON.stringify(allowedModels), c.req.param("id")).first<RouterKeyRow>();
  if (!row) return notFound("Router key not found");
  return c.json({ key: toRouterKey(row) });
});

admin.delete("/api/keys/:id", async (c) => {
  // ?permanent=true hard-deletes a key, but only once it is already revoked:
  // an active key must go through revoke first (two-step, so a stray delete
  // cannot silently kill a live client key).
  if (c.req.query("permanent") === "true") {
    const deleted = await c.env.DB.prepare("DELETE FROM router_keys WHERE id = ? AND revoked_at IS NOT NULL")
      .bind(c.req.param("id")).run();
    if (deleted.meta.changes) return c.body(null, 204);
    const existing = await c.env.DB.prepare("SELECT id FROM router_keys WHERE id = ?")
      .bind(c.req.param("id")).first("id");
    return existing
      ? errorResponse(409, "key_not_revoked", "Revoke the key before deleting it permanently")
      : notFound("Router key not found");
  }
  const revoked = await c.env.DB.prepare("UPDATE router_keys SET revoked_at = COALESCE(revoked_at, unixepoch()) WHERE id = ?")
    .bind(c.req.param("id")).run();
  return revoked.meta.changes ? c.body(null, 204) : notFound("Router key not found");
});

const FREEPI_AUTH_URL = "https://api.freepi.ai";
const FREEPI_CONSENT_VERSION = "4";

function freepiHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

admin.post("/api/freepi/connect", async () => {
  let res: Response;
  try {
    res = await fetch(`${FREEPI_AUTH_URL}/auth/connect/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-freepi-signin-exp": "1" },
      body: JSON.stringify({
        consent_version: FREEPI_CONSENT_VERSION,
        client: { os: "linux", cli_version: FREEPI_CLI_VERSION },
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
  } catch (error) {
    throw new AdminError(502, "freepi_upstream_error", `Could not reach FreePi: ${error instanceof Error ? error.message : "network error"}`);
  }
  if (!res.ok) throw new AdminError(502, "freepi_upstream_error", `FreePi connect failed (${res.status})`);
  const connect = await res.json<{
    session_id?: string; confirm_code?: string; connect_url?: string; interval?: number; expires_in?: number; poll_secret?: string;
  }>();
  const connectUrl = freepiHttpsUrl(connect.connect_url);
  if (!connect.session_id || !connect.confirm_code?.trim() || !connectUrl) {
    throw new AdminError(502, "freepi_upstream_error", "FreePi returned an incomplete connect session");
  }
  return Response.json({
    sessionId: connect.session_id,
    confirmCode: connect.confirm_code,
    connectUrl,
    interval: typeof connect.interval === "number" && Number.isFinite(connect.interval) ? Math.max(1, connect.interval) : 2,
    expiresIn: typeof connect.expires_in === "number" && Number.isFinite(connect.expires_in) ? connect.expires_in : 1800,
    ...(connect.poll_secret ? { pollSecret: connect.poll_secret } : {}),
    flow: "connect" as const,
  });
});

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
      body: JSON.stringify({ session_id: device.session_id, consent_version: FREEPI_CONSENT_VERSION }),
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
    flow: "device" as const,
  });
});

admin.post("/api/freepi/poll", async (c) => {
  const { sessionId, pollSecret, accountId, label, enabled, flow } = await parseBody(c.req.raw, freepiPollSchema);
  const pollPath = flow === "connect" ? "/auth/connect/poll" : "/auth/token";
  let res: Response;
  try {
    res = await fetch(`${FREEPI_AUTH_URL}${pollPath}`, {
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
      await invalidateProviderAccountConfig(c.env, "freepi", accountId);
      await afterCredentialUpdate(c.env, accountId);
      return c.json({ status: "complete", accountId });
    }
    const id = crypto.randomUUID();
    const credential = await secureCredential(c.env, id, data.token);
    await db.batch([
      db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled) VALUES (?, ?, 'freepi', ?, ?)")
        .bind(id, label, id, Number(enabled)),
      replaceCredential(db, id, credential),
    ]);
    invalidateProviderCredentialCaches();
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

admin.post("/api/antigravity/session", async (c) => {
  const state = crypto.randomUUID();
  const { verifier, challenge } = await createPkcePair();
  await counted('kvWrites',c.env.SEARCH_CACHE.put(`antigravity_oauth:${state}`, verifier, { expirationTtl: 600 })).catch(() => {});
  const url = buildAntigravityAuthUrl(ANTIGRAVITY_REDIRECT_URI, state, challenge);
  return c.json({ url, state });
});

admin.get("/api/antigravity/login", async (c) => {
  return c.redirect(buildAntigravityAuthUrl(ANTIGRAVITY_REDIRECT_URI, crypto.randomUUID()));
});

admin.post("/api/antigravity/poll", async (c) => {
  const { code, state, accountId, label, enabled } = await parseBody(c.req.raw, antigravityPollSchema);
  let codeVerifier: string | undefined;
  if (state) {
    const stored = await counted('kvReads',c.env.SEARCH_CACHE.get(`antigravity_oauth:${state}`)).catch(() => null);
    if (!stored) {
      return errorResponse(400, "invalid_oauth_state", "OAuth session expired or state is invalid. Generate a new sign-in link.");
    }
    codeVerifier = stored;
  }
  let tokens;
  try {
    tokens = await exchangeAntigravityCode(code, ANTIGRAVITY_REDIRECT_URI, codeVerifier, c.env);
  } catch (error) {
    throw new AdminError(502, "antigravity_upstream_error", `Token exchange failed: ${error instanceof Error ? error.message : "network error"}`);
  }
  if (state) {
    await counted('kvDeletes',c.env.SEARCH_CACHE.delete(`antigravity_oauth:${state}`)).catch(() => {});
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
    await invalidateProviderAccountConfig(c.env, "antigravity", accountId);
    await afterCredentialUpdate(c.env, accountId);
    return c.json({ status: "complete", accountId, ...(discovered.email ? { email: discovered.email } : {}) });
  }
  const id = crypto.randomUUID();
  const credential = await secureCredential(c.env, id, bundle);
  await db.batch([
    db.prepare("INSERT INTO provider_accounts (id, label, provider, secret_ref, enabled) VALUES (?, ?, 'antigravity', ?, ?)")
      .bind(id, finalLabel, id, Number(enabled)),
    replaceCredential(db, id, credential),
  ]);
  invalidateProviderCredentialCaches();
  return c.json({ status: "complete", accountId: id, ...(discovered.email ? { email: discovered.email } : {}) }, 201);
});

admin.put("/api/settings/firecrawl", async (c) => {
  const { apiKey, label } = await parseBody(c.req.raw, firecrawlKeySchema);
  const existing = await readStoredFirecrawlKeys(c.env as FirecrawlEnv).catch(() => []);
  const next = [
    ...existing,
    { id: crypto.randomUUID(), label: label ?? `Firecrawl #${existing.length + 1}`, apiKey },
  ].slice(0, 20);
  const credential = await secureCredential(c.env, FIRECRAWL_CREDENTIAL_ID, JSON.stringify(next));
  await replaceGatewaySetting(c.env.DB, GATEWAY_FIRECRAWL_KEY, credential).run();
  return c.json({ configured: true, count: next.length });
});

admin.post("/api/settings/firecrawl/keys", async (c) => {
  const { apiKey, label } = await parseBody(c.req.raw, firecrawlKeySchema);
  const existing = await readStoredFirecrawlKeys(c.env as FirecrawlEnv).catch(() => []);
  if (existing.length >= 20) {
    throw new AdminError(400, "too_many_keys", "Maximum of 20 Firecrawl keys supported");
  }
  const id = crypto.randomUUID();
  const next = [...existing, { id, label: label ?? `Firecrawl #${existing.length + 1}`, apiKey }];
  const credential = await secureCredential(c.env, FIRECRAWL_CREDENTIAL_ID, JSON.stringify(next));
  await replaceGatewaySetting(c.env.DB, GATEWAY_FIRECRAWL_KEY, credential).run();
  return c.json({ id, count: next.length }, 201);
});

admin.delete("/api/settings/firecrawl/keys/:id", async (c) => {
  const keyId = c.req.param("id");
  const existing = await readStoredFirecrawlKeys(c.env as FirecrawlEnv).catch(() => []);
  const next = existing.filter((k) => k.id !== keyId);
  if (next.length === existing.length) return notFound("Firecrawl key not found");
  if (next.length === 0) {
    await c.env.DB.prepare("DELETE FROM gateway_settings WHERE key = ?").bind(GATEWAY_FIRECRAWL_KEY).run();
    return c.body(null, 204);
  }
  const credential = await secureCredential(c.env, FIRECRAWL_CREDENTIAL_ID, JSON.stringify(next));
  await replaceGatewaySetting(c.env.DB, GATEWAY_FIRECRAWL_KEY, credential).run();
  return c.body(null, 204);
});

admin.delete("/api/settings/firecrawl", async (c) => {
  await c.env.DB.prepare("DELETE FROM gateway_settings WHERE key = ?").bind(GATEWAY_FIRECRAWL_KEY).run();
  return c.body(null, 204);
});

admin.post("/api/accounts/:id/reset-cooldown", async (c) => {
  const id = c.req.param("id");
  const exists = await c.env.DB.prepare("SELECT id FROM provider_accounts WHERE id = ?").bind(id).first<string>("id");
  if (!exists) return notFound("Provider account not found");
  await clearRoutingAccount(c.env, id, c.req.query('scope') === 'credentials');
  return c.json({ ok: true });
});

async function loadAccountRow({ env, req }: { env: Env; req: { param: (name: string) => string } }) {
  const id = req.param("id");
  return { id, row: await findAccountRow(env, id) };
}

function findAccountRow(env: Env, id: string) {
  return env.DB.prepare(`SELECT a.id, a.label, a.provider, a.enabled, a.secret_ref, a.custom_config, a.model_prefix, a.proxy_url, a.upstream_api_type, a.strip_unsupported, k.iv, k.ciphertext
    FROM provider_accounts a LEFT JOIN provider_credentials k ON k.account_id = a.id WHERE a.id = ?`)
    .bind(id).first<{ id: string; label: string | null; provider: ProviderName; enabled: number; secret_ref: string;
      upstream_api_type: CustomProviderSettings['upstreamApiType'] | null; strip_unsupported: number;
      custom_config: string | null; model_prefix: string | null; proxy_url: string | null; iv: string | null; ciphertext: string | null }>();
}

async function loadAccountKey(env: Env, id: string, row: { provider: ProviderName; secret_ref: string; iv: string | null; ciphertext: string | null }): Promise<string | undefined> {
  if (row.iv && row.ciphertext) {
    try { return await decryptCredential(env.ADMIN_CREDENTIALS_KEY, id, { iv: row.iv, ciphertext: row.ciphertext }); } catch { return undefined; }
  }
  if (isCustomProviderType(row.provider)) return undefined;
  try { return readProviderKeys(env.PROVIDER_API_KEYS).get(row.secret_ref); } catch { return undefined; }
}

admin.post("/api/accounts/fetch-models", async (c) => {
  const body = await parseBody(c.req.raw, fetchCustomModelsSchema);
  const { accountId, type } = body;
  const row = accountId ? await findAccountRow(c.env, accountId) : null;
  if (accountId && row?.provider !== type) return notFound("Custom provider account not found");
  const stored = row ? readCustomProvider(row.custom_config) : null;
  const config = resolveCustomSettings(type, body, c.var.routerHop.origin, stored);
  const apiKey = body.apiKey ?? (row ? await loadAccountKey(c.env, row.id, row) : undefined);
  if (!apiKey) throw new AdminError(400, "missing_key", "Enter an API key to fetch models", "apiKey");
  const extraHeaders = body.extra_headers ?? (row ? await decryptCustomHeaders(c.env, row.id, stored) : {});
  const adapter = customProviderAdapter(type, config, extraHeaders, c.var.routerHop.origin);
  const hop = c.var.routerHop;
  const timeout = AbortSignal.timeout(config.request_timeout_ms);
  const signal = AbortSignal.any([c.req.raw.signal, timeout]);
  const secrets = [apiKey, ...(adapter.errorSecrets ?? [])];
  let payload: unknown;
  try {
    const request = await adapter.models!(apiKey);
    const headers = routedProviderHeaders(request, adapter.isRouter, hop);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    const res = await fetch(request.url, { headers, signal, redirect: "error" });
    if (!res.ok) {
      const text = await readText(res.body, 64 * 1024).catch(() => "");
      throw new AdminError(502, "model_fetch_failed", extractUpstreamErrorMessage(res.status, text, secrets));
    }
    payload = await readJson(res.body, 4 * 1024 * 1024);
    checkPayloadError(payload);
  } catch (error) {
    if (error instanceof AdminError) throw error;
    if (timeout.aborted) throw new AdminError(504, "model_fetch_failed", "The provider model request timed out");
    throw new AdminError(502, "model_fetch_failed", "Could not load the provider model list");
  }
  const { ids, meta } = parseProviderModelMeta(payload);
  const models = [...new Set(ids)].flatMap((id) => {
    if (redact(id, secrets) !== id) return [];
    const data = meta[id];
    const parsed = customModelSchema.safeParse({ id, context_length: data?.contextLength,
      reasoning_efforts: data?.reasoningEfforts,
      supports_tools: data?.supportsTools, supports_vision: data?.supportsVision, supports_reasoning: data?.supportsReasoning });
    return parsed.success ? [parsed.data] : [];
  }).slice(0, MAX_CUSTOM_MODELS);
  return c.json({ models });
});

admin.get("/api/accounts/:id/models", async (c) => {
  const { id, row } = await loadAccountRow(c);
  if (!row) return notFound("Provider account not found");
  if (isCustomProviderType(row.provider)) {
    const models = readCustomProvider(row.custom_config)?.models ?? [];
    return c.json({ models: models.map((model) => ({ ...model, enabled: true, custom: true })), configured: true, catalogOk: true });
  }
  if (c.req.query("refresh") === "1") {
    await invalidateAccountModelCache(c.env, row.provider, id);
  }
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
      const { url, headers, method = "GET", body: reqBody } = await adapter.models(apiKey, c.env);
      const res = await fetch(url, {
        method,
        headers: routedProviderHeaders({ url, headers }, adapter.isRouter, c.var.routerHop),
        ...(reqBody !== undefined ? { body: reqBody } : {}),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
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

const D1_ROWS_PER_STATEMENT = 25;
const D1_STATEMENTS_PER_BATCH = 20;

async function upsertProviderModelsBatch(
  db: D1Database,
  accountId: string,
  entries: readonly [string, boolean][],
): Promise<void> {
  if (!entries.length) return;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < entries.length; i += D1_ROWS_PER_STATEMENT) {
    const slice = entries.slice(i, i + D1_ROWS_PER_STATEMENT);
    const placeholders = slice.map(() => "(?, ?, ?)").join(", ");
    const params: (string | number)[] = [];
    for (const [modelId, enabled] of slice) {
      params.push(accountId, modelId, Number(enabled));
    }
    statements.push(
      db.prepare(`INSERT INTO provider_models (account_id, model_id, enabled) VALUES ${placeholders}
        ON CONFLICT(account_id, model_id) DO UPDATE SET enabled = excluded.enabled`).bind(...params),
    );
  }
  for (let i = 0; i < statements.length; i += D1_STATEMENTS_PER_BATCH) {
    await db.batch(statements.slice(i, i + D1_STATEMENTS_PER_BATCH));
  }
}

admin.put("/api/accounts/:id/models", async (c) => {
  const id = c.req.param("id");
  const body = await parseBody(c.req.raw, providerModelsSchema, maxModelsBodyBytes);
  const { row } = await loadAccountRow(c);
  if (!row) return notFound("Provider account not found");
  if (isCustomProviderType(row.provider)) {
    throw new AdminError(400, "invalid_request", "Update custom models with PATCH on the account", "models");
  }

  const db = c.env.DB;
  if ("models" in body) {
    const unique = [...new Map(body.models.map((m) => [m.id, m.enabled])).entries()];
    await db.prepare("DELETE FROM provider_models WHERE account_id = ?").bind(id).run();
    await upsertProviderModelsBatch(db, id, unique);
    await invalidateProviderAccountConfig(c.env, row.provider, id);
    return c.json({ ok: true, count: unique.length, enabledCount: unique.filter(([, e]) => e).length });
  }

  const enableSet = new Set(body.enable);
  const disableSet = new Set(body.disable);
  const { results: existingRows } = await db.prepare("SELECT model_id, enabled FROM provider_models WHERE account_id = ?")
    .bind(id).all<{ model_id: string; enabled: number }>();

  const updates = new Map<string, boolean>();
  if (existingRows.length === 0 && disableSet.size > 0) {
    // First-time configuration with disabled models: preserve other catalog models as enabled.
    const cached = await counted('kvReads',c.env.SEARCH_CACHE.get<{ ids?: unknown }>(`catalog:v3:${row.provider}:${id}`, "json")).catch(() => null);
    let catalogIds = Array.isArray(cached?.ids) ? cached.ids.filter((x): x is string => typeof x === "string") : [];
    if (!catalogIds.length) {
      const adapter = adapters[row.provider];
      const apiKey = await loadAccountKey(c.env, id, row);
      if (adapter?.models && apiKey) {
        try {
          const { url, headers } = await adapter.models(apiKey, c.env);
          const res = await fetch(url, {
            headers: routedProviderHeaders({ url, headers }, adapter.isRouter, c.var.routerHop),
            signal: AbortSignal.timeout(10_000), redirect: "error",
          });
          if (res.ok) catalogIds = parseProviderModelIds(await res.json().catch(() => ({})));
        } catch { /* fallback to explicit changes */ }
      }
    }
    for (const modelId of catalogIds) {
      updates.set(modelId, !disableSet.has(modelId));
    }
  }

  for (const modelId of enableSet) updates.set(modelId, true);
  for (const modelId of disableSet) updates.set(modelId, false);

  await upsertProviderModelsBatch(db, id, [...updates.entries()]);
  await invalidateProviderAccountConfig(c.env, row.provider, id);

  const stats = await db.prepare(
    "SELECT COUNT(*) AS count, COALESCE(SUM(enabled), 0) AS enabledCount FROM provider_models WHERE account_id = ?",
  ).bind(id).first<{ count: number; enabledCount: number }>();
  return c.json({ ok: true, count: stats?.count ?? updates.size, enabledCount: stats?.enabledCount ?? 0 });
});

function sanitizeErrorText(text: string, knownSecrets?: readonly (string | undefined)[]): string {
  return redact(text, knownSecrets).replace(/\s+/g, " ").trim().slice(0, 300);
}

function extractUpstreamErrorMessage(status: number, bodyText: string, knownSecrets: readonly string[]): string {
  const detail = redactUpstreamError(bodyText, knownSecrets);
  return `HTTP ${status}${detail ? `: ${detail}` : ""}`;
}

const testRequest = z.strictObject({ request: z.union([chatSchema, responsesSchema.transform(responsesToChat)]).optional() });
admin.post("/api/accounts/:id/test", async (c) => {
  const { id, row } = await loadAccountRow(c);
  if (!row) return notFound("Provider account not found");
  const exact = c.req.raw.body ? (await parseBody(c.req.raw, testRequest, 4 * 1024 * 1024)).request : undefined;
  const apiKey = await loadAccountKey(c.env, id, row);
  if (!apiKey) return errorResponse(400, "missing_key", "No API key is configured for this account");
  // Test through the same egress the chat path uses, so a broken proxy
  // fails the test instead of passing on a direct connection.
  const proxy = await resolveAccountProxy(c.env, row);
  const transport = proxy ? createProxyTransport(proxy, cloudflareSocketDial) : undefined;

  if (exact || isCustomProviderType(row.provider)) {
    const config = readCustomProvider(row.custom_config);
    const prefix = (row.model_prefix || config?.prefix || (isCustomProviderType(row.provider) ? customPrefix(row.provider) : row.provider)) + '/';
    const requested = exact?.model.startsWith(prefix) ? exact.model.slice(prefix.length) : exact?.model;
    const model = requested === undefined ? config?.models[0]?.id : findCustomModel(config, requested)?.id ?? requested;
    if (!model) throw new AdminError(400, "missing_model", "Add a model before testing this provider", "models");
    const modelCount = config?.models.length ?? 1;
    const startedAt = Date.now();
    const routerHop = c.var.routerHop;
    const details = { requestBodies: [] as string[], strippedParameters: [] as string[], errors: [] as string[] };
    let status = 200;
    let upstreamError: string | undefined;
    let streamFailure: UpstreamError | undefined;
    try {
      const adapter = await accountAdapter(c.env, id, row, routerHop.origin);
      const probe = (field: "max_tokens" | "max_completion_tokens") => {
        upstreamError = undefined;
        return executeProvider(adapter, {
          input: exact ?? { model, messages: [{ role: "user", content: "hi" }], [field]: 16, stream: false },
          upstreamModel: model, created: Math.floor(startedAt / 1000), accountId: id, routerHop,
        }, apiKey, c.req.raw.signal, {
          transport,
          stripUnsupportedParameters: !!row.strip_unsupported,
          stream: { keepAliveMs: Number(c.env.SSE_KEEP_ALIVE_MS), onFinish(_usage, failure) { streamFailure = failure; } },
          onRetry() { upstreamError = undefined; },
          onStripped(fields) { details.strippedParameters.push(...fields); },
          onSanitizedRequestBody(body) { details.requestBodies.push(body.slice(0, 65536)); },
          onUpstreamResponse(code, detail) {
            status = code;
            upstreamError = detail;
            if (detail) details.errors.push(`HTTP ${code}: ${detail}`);
          },
        });
      };
      const response = await probe("max_tokens").catch((error: unknown) => {
        if (!exact && row.provider === "openai-compatible" && error instanceof UpstreamError && error.code === "unsupported_max_tokens") {
          return probe("max_completion_tokens");
        }
        throw error;
      });
      if (exact?.stream) {
        await response.body?.pipeTo(new WritableStream());
        if (streamFailure) throw streamFailure;
      } else await response.body?.cancel();
      return c.json({ ok: true, status, latencyMs: Date.now() - startedAt, modelCount, details });
    } catch (error) {
      const status = error instanceof UpstreamError ? error.status : 502;
      const detail = upstreamError !== undefined ? `HTTP ${status}${upstreamError ? `: ${upstreamError}` : ""}`
        : status === 504 ? "The provider request timed out"
        : error instanceof UpstreamError ? sanitizeErrorText(error.message, [apiKey]) : "Could not complete a test request";
      return c.json({ ok: false, status, latencyMs: Date.now() - startedAt, modelCount, error: detail, details });
    }
  }

  const adapter = adapters[row.provider];
  if (!adapter?.models) return c.json({ ok: true, status: 200, latencyMs: 0, modelCount: 0 });
  const { url, headers, method = "GET", body: reqBody } = await adapter.models(apiKey, c.env);
  const startedAt = Date.now();
  try {
    const init = {
      method,
      headers: routedProviderHeaders({ url, headers }, adapter.isRouter, c.var.routerHop),
      body: reqBody === undefined ? undefined : typeof reqBody === "string" ? reqBody : JSON.stringify(reqBody),
      signal: AbortSignal.timeout(10_000),
    };
    const res = transport ? await transport(url, init) : await fetch(url, { ...init, redirect: "error" });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const rawBody = await readText(res.body, 65536).catch(() => "");
      const errorMsg = extractUpstreamErrorMessage(res.status, rawBody, [apiKey]);
      console.error(JSON.stringify({
        message: "provider_test_failed",
        provider: row.provider,
        accountId: id,
        method,
        url,
        modelId: null,
        status: res.status,
        body: redactUpstreamError(rawBody, [apiKey]),
      }));
      return c.json({ ok: false, status: res.status, latencyMs, modelCount: 0, error: errorMsg });
    }
    const ids = parseProviderModelIds(await res.json().catch(() => ({})));
    return c.json({ ok: true, status: res.status, latencyMs, modelCount: ids.length });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Connection failed";
    console.error(JSON.stringify({
      message: "provider_test_exception",
      provider: row.provider,
      accountId: id,
      method,
      url,
      modelId: null,
      detail: sanitizeErrorText(detail, [apiKey]),
    }));
    return c.json({
      ok: false,
      status: 502,
      latencyMs: Date.now() - startedAt,
      modelCount: 0,
      error: sanitizeErrorText(detail, [apiKey]),
    });
  }
});

admin.onError((error) => {
  if (error instanceof AdminError) return errorResponse(error.status, error.code, error.message, { param: error.param });
  if (error.message.includes("UNIQUE constraint failed")) return errorResponse(409, "conflict", "That alias or target already exists");
  if (error.message.includes("FOREIGN KEY constraint failed")) return errorResponse(409, "stale_account", "A referenced account no longer exists. Reload the configuration and try again");
  console.error(JSON.stringify({ message: "admin_request_failed", detail: redact(error.message) }));
  return errorResponse(500, "internal_error", "Unable to save or load the admin configuration");
});
