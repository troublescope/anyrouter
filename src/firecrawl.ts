import { counted } from './operations';
import { z } from "zod";
import { decryptCredential, sha256Hex } from "./credentials";
import { redact } from "./redact";
import type { EncryptedCredential } from "./credentials";

const FIRECRAWL_API_URL = "https://api.firecrawl.dev/v1";
const CACHE_TTL_SECONDS = 900;
export const FIRECRAWL_SETTING_KEY = "firecrawl_api_key";
export const FIRECRAWL_CREDENTIAL_ID = "setting:firecrawl_api_key";

export type FirecrawlEnv = Env & { FIRECRAWL_API_KEY?: string };

export const webfetchSchema = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  formats: z.array(z.enum(["markdown", "html", "links"])).min(1).max(3).default(["markdown"]),
  onlyMainContent: z.boolean().default(true),
});

export type WebFetchInput = z.infer<typeof webfetchSchema>;

export interface WebFetchResult {
  url: string;
  title?: string;
  markdown?: string;
  html?: string;
  links?: string[];
  cached: boolean;
}

export class FirecrawlError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [, a, b] = ipv4.map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  }
  // Only global-unicast IPv6 literals are public. This also blocks IPv4-mapped
  // and compatible forms such as ::ffff:7f00:1 (loopback), which bypass IPv4 checks.
  if (host.includes(":") && (!/^[23][0-9a-f]{3}:/i.test(host) || host.startsWith("2002:"))) return true;
  return false;
}

export function validatePublicUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FirecrawlError(400, "invalid_url", "Provide a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FirecrawlError(400, "invalid_url", "Only http and https URLs are supported");
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new FirecrawlError(400, "blocked_url", "Private or local network URLs are not allowed");
  }
  return parsed.toString();
}

async function readStoredFirecrawlRow(env: FirecrawlEnv): Promise<EncryptedCredential | null> {
  try {
    return await env.DB.prepare("SELECT iv, ciphertext FROM gateway_settings WHERE key = ?")
      .bind(FIRECRAWL_SETTING_KEY).first<EncryptedCredential>();
  } catch {
    return null;
  }
}

export interface StoredFirecrawlKey {
  id: string;
  label: string;
  apiKey: string;
}

export interface FirecrawlKeySummary {
  id: string;
  label: string;
  masked: string;
  source: "encrypted" | "worker-secret";
}

function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 10) return "••••••••";
  return `${trimmed.slice(0, 5)}…${trimmed.slice(-4)}`;
}

export function parseStoredFirecrawlKeys(raw: string): StoredFirecrawlKey[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is StoredFirecrawlKey =>
            Boolean(item && typeof item === "object" && typeof (item as StoredFirecrawlKey).id === "string" &&
              typeof (item as StoredFirecrawlKey).label === "string" && typeof (item as StoredFirecrawlKey).apiKey === "string" &&
              (item as StoredFirecrawlKey).apiKey.trim().length > 0))
          .map((item) => ({ id: item.id, label: item.label.trim() || "Firecrawl", apiKey: item.apiKey.trim() }));
      }
    } catch {
      return [];
    }
  }
  return [{ id: "default", label: "Default", apiKey: trimmed }];
}

function envFirecrawlKeys(env: FirecrawlEnv): string[] {
  const raw = env.FIRECRAWL_API_KEY?.trim();
  if (!raw) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export async function readStoredFirecrawlKeys(env: FirecrawlEnv): Promise<StoredFirecrawlKey[]> {
  const row = await readStoredFirecrawlRow(env);
  if (!row) return [];
  try {
    const decrypted = await decryptCredential(env.ADMIN_CREDENTIALS_KEY, FIRECRAWL_CREDENTIAL_ID, row);
    return parseStoredFirecrawlKeys(decrypted);
  } catch {
    throw new FirecrawlError(503, "firecrawl_not_configured", "Stored Firecrawl API keys could not be decrypted");
  }
}

export async function listFirecrawlKeySummaries(env: FirecrawlEnv): Promise<FirecrawlKeySummary[]> {
  const stored = await readStoredFirecrawlKeys(env).catch(() => [] as StoredFirecrawlKey[]);
  const summaries: FirecrawlKeySummary[] = stored.map(({ id, label, apiKey }) => ({
    id,
    label,
    masked: maskApiKey(apiKey),
    source: "encrypted",
  }));
  const envKeys = envFirecrawlKeys(env);
  envKeys.forEach((key, idx) => {
    summaries.push({
      id: `worker-secret-${idx + 1}`,
      label: envKeys.length > 1 ? `Worker secret #${idx + 1}` : "Worker secret",
      masked: maskApiKey(key),
      source: "worker-secret",
    });
  });
  return summaries;
}

export async function hasFirecrawlKey(env: FirecrawlEnv): Promise<boolean> {
  if (envFirecrawlKeys(env).length > 0) return true;
  const stored = await readStoredFirecrawlKeys(env).catch(() => [] as StoredFirecrawlKey[]);
  return stored.length > 0;
}

async function requireFirecrawlKeys(env: FirecrawlEnv): Promise<string[]> {
  const stored = await readStoredFirecrawlKeys(env);
  const all = [...stored.map((k) => k.apiKey), ...envFirecrawlKeys(env)];
  const unique = [...new Set(all)];
  if (!unique.length) {
    throw new FirecrawlError(503, "firecrawl_not_configured", "Configure at least one Firecrawl API key in the admin dashboard before using webfetch");
  }
  return unique;
}

async function callFirecrawlWithKeys<T>(
  env: FirecrawlEnv,
  keys: string[],
  runner: (apiKey: string) => Promise<{ status: number; data?: T; errorMessage?: string }>,
): Promise<T> {
  const keyHashes = await Promise.all(keys.map((k) => sha256Hex(k)));
  const cooldowns = await Promise.all(
    keyHashes.map((h) => counted('kvReads',env.SEARCH_CACHE.get(`firecrawl:cd:${h}`)).catch(() => null)),
  );
  const ready: { key: string; hash: string }[] = [];
  const cooling: { key: string; hash: string }[] = [];
  keys.forEach((key, idx) => {
    const item = { key, hash: keyHashes[idx]! };
    if (cooldowns[idx]) cooling.push(item);
    else ready.push(item);
  });
  const ordered = [...ready, ...cooling];

  let lastError: FirecrawlError | null = null;
  for (const { key, hash } of ordered) {
    try {
      const outcome = await runner(key);
      if (outcome.data !== undefined) {
        return outcome.data;
      }
      const status = outcome.status;
      if (status === 429 || status === 401 || status === 402 || status === 403 || status >= 500) {
        const ttl = status === 401 || status === 402 || status === 403 ? 600 : 60;
        await counted('kvWrites',env.SEARCH_CACHE.put(`firecrawl:cd:${hash}`, String(status), { expirationTtl: ttl })).catch(() => {});
      }
      lastError = new FirecrawlError(
        status === 429 ? 429 : 502,
        "firecrawl_upstream_error",
        outcome.errorMessage ?? `Firecrawl request failed (${status})`,
      );
    } catch (error) {
      if (error instanceof FirecrawlError) {
        lastError = error;
      } else {
        lastError = new FirecrawlError(502, "firecrawl_upstream_error", error instanceof Error ? error.message : "Firecrawl request failed");
      }
    }
  }
  throw lastError ?? new FirecrawlError(502, "firecrawl_upstream_error", "All Firecrawl API keys failed");
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function firecrawlFetch(env: FirecrawlEnv, input: WebFetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
  const keys = await requireFirecrawlKeys(env);
  const url = validatePublicUrl(input.url);
  const cacheKey = `webfetch:v1:${await sha256Hex(JSON.stringify({ url, formats: input.formats, onlyMainContent: input.onlyMainContent }))}`;

  const cached = await counted('kvReads',env.SEARCH_CACHE.get<Omit<WebFetchResult, "cached">>(cacheKey, "json")).catch(() => null);
  if (cached) return { ...cached, cached: true };

  const result = await callFirecrawlWithKeys<Omit<WebFetchResult, "cached">>(env, keys, async (apiKey) => {
    const res = await fetch(`${FIRECRAWL_API_URL}/scrape`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url, formats: input.formats, onlyMainContent: input.onlyMainContent }),
      signal: requestSignal(signal),
      redirect: "error",
    });
    if (!res.ok) {
      return { status: res.status, errorMessage: `Firecrawl scrape failed (${res.status})` };
    }
    const payload = await res.json<{
      success?: boolean;
      data?: { markdown?: string; html?: string; links?: string[]; metadata?: { title?: string; sourceURL?: string } };
    }>();
    if (!payload.success || !payload.data) {
      return { status: 502, errorMessage: "Firecrawl returned an empty scrape response" };
    }
    return {
      status: res.status,
      data: {
        url: payload.data.metadata?.sourceURL || url,
        ...(payload.data.metadata?.title ? { title: payload.data.metadata.title } : {}),
        ...(payload.data.markdown !== undefined ? { markdown: payload.data.markdown } : {}),
        ...(payload.data.html !== undefined ? { html: payload.data.html } : {}),
        ...(payload.data.links !== undefined ? { links: payload.data.links } : {}),
      },
    };
  });

  await counted('kvWrites',env.SEARCH_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS })).catch(() => {});
  return { ...result, cached: false };
}

export async function firecrawlSearch(env: FirecrawlEnv, query: string, limit = 5, signal?: AbortSignal) {
  const keys = await requireFirecrawlKeys(env);
  const trimmed = query.trim();
  if (!trimmed) throw new FirecrawlError(400, "invalid_query", "Search query cannot be empty");
  const cacheKey = `websearch:v1:${await sha256Hex(JSON.stringify({ query: trimmed, limit }))}`;

  const cached = await counted('kvReads',env.SEARCH_CACHE.get<unknown[]>(cacheKey, "json")).catch(() => null);
  if (cached) return { results: cached, cached: true };

  const results = await callFirecrawlWithKeys<unknown[]>(env, keys, async (apiKey) => {
    const res = await fetch(`${FIRECRAWL_API_URL}/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: trimmed, limit }),
      signal: requestSignal(signal),
      redirect: "error",
    });
    if (!res.ok) {
      return { status: res.status, errorMessage: `Firecrawl search failed (${res.status})` };
    }
    const payload = await res.json<{ success?: boolean; data?: unknown[] }>();
    if (!payload.success || !Array.isArray(payload.data)) {
      return { status: 502, errorMessage: "Firecrawl returned an empty search response" };
    }
    return { status: res.status, data: payload.data };
  });

  await counted('kvWrites',env.SEARCH_CACHE.put(cacheKey, JSON.stringify(results), { expirationTtl: CACHE_TTL_SECONDS })).catch(() => {});
  return { results, cached: false };
}

export const FIRECRAWL_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "web_fetch",
      description: "Fetch and extract clean markdown content from a public web page URL using Firecrawl.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The public http or https URL to fetch." },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "web_search",
      description: "Search the web using Firecrawl and return relevant results.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "The search query." },
        },
        required: ["query"],
      },
    },
  },
];

export async function runFirecrawlTool(
  env: FirecrawlEnv,
  name: string,
  rawArgs: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const args = JSON.parse(rawArgs) as Record<string, unknown>;
    if (name === "web_fetch" && typeof args.url === "string") {
      const fetched = await firecrawlFetch(env, { url: args.url, formats: ["markdown"], onlyMainContent: true }, signal);
      return JSON.stringify({ url: fetched.url, title: fetched.title, markdown: fetched.markdown?.slice(0, 24_000) });
    }
    if (name === "web_search" && typeof args.query === "string") {
      const searched = await firecrawlSearch(env, args.query, 5, signal);
      return JSON.stringify(searched.results);
    }
    return JSON.stringify({ error: "Invalid tool arguments" });
  } catch (error) {
    return JSON.stringify({ error: redact(error instanceof Error ? error.message : "Firecrawl tool failed") });
  }
}
