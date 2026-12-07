import { z } from "zod";
import { decryptCredential, sha256Hex } from "./credentials";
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
  if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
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

export async function hasFirecrawlKey(env: FirecrawlEnv): Promise<boolean> {
  if (env.FIRECRAWL_API_KEY?.trim()) return true;
  return Boolean(await readStoredFirecrawlRow(env));
}

async function requireFirecrawlKey(env: FirecrawlEnv): Promise<string> {
  const row = await readStoredFirecrawlRow(env);
  if (row) {
    try {
      const decrypted = await decryptCredential(env.ADMIN_CREDENTIALS_KEY, FIRECRAWL_CREDENTIAL_ID, row);
      if (decrypted.trim()) return decrypted.trim();
    } catch {
      throw new FirecrawlError(503, "firecrawl_not_configured", "Stored Firecrawl API key could not be decrypted");
    }
  }
  const key = env.FIRECRAWL_API_KEY?.trim();
  if (!key) {
    throw new FirecrawlError(503, "firecrawl_not_configured", "Configure Firecrawl API key in the admin dashboard before using webfetch");
  }
  return key;
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function firecrawlFetch(env: FirecrawlEnv, input: WebFetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
  const apiKey = await requireFirecrawlKey(env);
  const url = validatePublicUrl(input.url);
  const cacheKey = `webfetch:v1:${await sha256Hex(JSON.stringify({ url, formats: input.formats, onlyMainContent: input.onlyMainContent }))}`;

  const cached = await env.SEARCH_CACHE.get<Omit<WebFetchResult, "cached">>(cacheKey, "json").catch(() => null);
  if (cached) return { ...cached, cached: true };

  const res = await fetch(`${FIRECRAWL_API_URL}/scrape`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url, formats: input.formats, onlyMainContent: input.onlyMainContent }),
    signal: requestSignal(signal),
    redirect: "error",
  });
  if (!res.ok) {
    throw new FirecrawlError(res.status === 429 ? 429 : 502, "firecrawl_upstream_error", `Firecrawl scrape failed (${res.status})`);
  }
  const payload = await res.json<{
    success?: boolean;
    data?: { markdown?: string; html?: string; links?: string[]; metadata?: { title?: string; sourceURL?: string } };
  }>();
  if (!payload.success || !payload.data) {
    throw new FirecrawlError(502, "firecrawl_upstream_error", "Firecrawl returned an empty scrape response");
  }

  const result: Omit<WebFetchResult, "cached"> = {
    url: payload.data.metadata?.sourceURL || url,
    ...(payload.data.metadata?.title ? { title: payload.data.metadata.title } : {}),
    ...(payload.data.markdown !== undefined ? { markdown: payload.data.markdown } : {}),
    ...(payload.data.html !== undefined ? { html: payload.data.html } : {}),
    ...(payload.data.links !== undefined ? { links: payload.data.links } : {}),
  };
  await env.SEARCH_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {});
  return { ...result, cached: false };
}

export async function firecrawlSearch(env: FirecrawlEnv, query: string, limit = 5, signal?: AbortSignal) {
  const apiKey = await requireFirecrawlKey(env);
  const trimmed = query.trim();
  if (!trimmed) throw new FirecrawlError(400, "invalid_query", "Search query cannot be empty");
  const cacheKey = `websearch:v1:${await sha256Hex(JSON.stringify({ query: trimmed, limit }))}`;

  const cached = await env.SEARCH_CACHE.get<unknown[]>(cacheKey, "json").catch(() => null);
  if (cached) return { results: cached, cached: true };

  const res = await fetch(`${FIRECRAWL_API_URL}/search`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: trimmed, limit }),
    signal: requestSignal(signal),
    redirect: "error",
  });
  if (!res.ok) {
    throw new FirecrawlError(res.status === 429 ? 429 : 502, "firecrawl_upstream_error", `Firecrawl search failed (${res.status})`);
  }
  const payload = await res.json<{ success?: boolean; data?: unknown[] }>();
  if (!payload.success || !Array.isArray(payload.data)) {
    throw new FirecrawlError(502, "firecrawl_upstream_error", "Firecrawl returned an empty search response");
  }
  await env.SEARCH_CACHE.put(cacheKey, JSON.stringify(payload.data), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {});
  return { results: payload.data, cached: false };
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
    return JSON.stringify({ error: error instanceof Error ? error.message : "Firecrawl tool failed" });
  }
}
