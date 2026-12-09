import { createOpenAICompatibleAdapter } from "./openai";
import { redact } from "../redact";
import type { ChatRequest } from "../api/chat-schema";
import type { ProviderAdapter, ProviderCall } from "./types";

/**
 * FreePi requests shaped exactly like the official free-pi CLI's.
 *
 * On every completion the CLI (src/provider.ts buildProviderConfig +
 * src/vendor/pi-ads/turn.ts + src/cost-experiment.ts) sends:
 *   Authorization: Bearer <jwt>
 *   x-session-id: <uuid chosen once per pi session at launch>
 *   x-client-version: <CLI version, e.g. "0.6.34">
 *   x-turn-id: <uuid per user message, shared by its tool-call follow-ups>
 *   x-freepi-cost-exp: <cost A/B arm>        (only when the server assigned one)
 *   x-freepi-ad-token: <click_token>         (only after a rendered ad)
 * plus Content-Type/Accept from its HTTP layer (added by execute.ts).
 *
 * Ads are accepted and fulfilled here (the zero-CPU equivalent of the CLI's
 * render path): a fire-and-forget /ads/next fetch runs like the CLI's banner
 * loop, fires the Gravity impression beacon when present, posts
 * /ads/impression, and only then is the click_token spent — once — on a later
 * completion via x-freepi-ad-token. The ad creative itself is never forwarded:
 * router clients receive clean model output, exactly as with an ad-blocked CLI.
 */

interface FreePiAd {
  adId: string;
  clickToken: string;
  clickUrl: string;
  impUrl?: string;
  source?: string;
}

const AD_REFRESH_MS = 60_000;
const AD_FETCH_TIMEOUT_MS = 6_500;
const AD_IMPRESSION_TIMEOUT_MS = 3_000;
const GRAVITY_CONTEXT_MAX_BYTES = 8192;
const AD_CONTEXT_MAX_CHARS = 1000;
const GRAVITY_SDK_VERSION = "1.4.0";

function isGravityImpUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && /(^|\.)trygravity\.(ai|com)$/.test(url.hostname);
  } catch {
    return false;
  }
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function jwtSub(jwt: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(atob(jwt.split(".")[1]?.replaceAll("-", "+").replaceAll("_", "/") ?? ""));
    if (payload && typeof payload === "object" && "sub" in payload && typeof (payload as { sub: unknown }).sub === "string") {
      return (payload as { sub: string }).sub;
    }
  } catch { /* not a JWT we can read */ }
  return undefined;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface AdState {
  token?: string;
  lastRefreshAt?: number;
  inFlight?: boolean;
}

const adStates = new Map<string, AdState>();

function adStateFor(apiKey: string): AdState {
  const key = fingerprint(apiKey);
  let state = adStates.get(key);
  if (!state) { state = {}; adStates.set(key, state); }
  return state;
}

function messageText(message: ChatRequest["messages"][number]): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const texts: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") texts.push(part.text);
  }
  return texts.join("\n");
}

function cutForAdContext(text: string): string {
  const full = redact(text.slice(0, 20_000)).slice(0, AD_CONTEXT_MAX_CHARS);
  return full.length > text.slice(0, 20_000).length && /\S/.test(text[full.length] ?? "") ? full.replace(/\S+$/, "").trimEnd() : full;
}

function adContextHeaderValue(messages: ChatRequest["messages"]): string | undefined {
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const pair: { user?: string; assistant?: string } = {};
  if (lastUser && messageText(lastUser).trim()) pair.user = cutForAdContext(messageText(lastUser).trim());
  if (lastAssistant && messageText(lastAssistant).trim()) pair.assistant = cutForAdContext(messageText(lastAssistant).trim());
  if (!pair.user && !pair.assistant) return undefined;
  return base64UrlEncode(JSON.stringify(pair));
}

async function gravityContextValue(apiKey: string, sessionId: string): Promise<string | undefined> {
  const sub = jwtSub(apiKey);
  if (!sub) return undefined;
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    const context = {
      sessionId,
      user: { id: await sha256Hex(sub) },
      device: {
        ua: `gravity-js/${GRAVITY_SDK_VERSION} (Linux unknown; unknown)`,
        os: "linux",
        browser: "cli",
        device_type: "desktop",
        timezone: timeZone,
        locale,
        language: (locale ?? "en").split("-")[0],
        platform: "linux",
        arch: "unknown",
        screen_width: 80,
        screen_height: 24,
        viewport_width: 80,
        viewport_height: 24,
        runtime: "unknown",
      },
    };
    const encoded = base64UrlEncode(JSON.stringify(context));
    return encoded.length <= GRAVITY_CONTEXT_MAX_BYTES ? encoded : undefined;
  } catch {
    return undefined;
  }
}

function parseAd(body: unknown): FreePiAd | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const { ad_id: adId, click_token: clickToken, click_url: clickUrl, imp_url: impUrl, source } = record;
  if (typeof adId !== "string" || !adId || typeof clickToken !== "string" || !clickToken) return undefined;
  if (typeof clickUrl !== "string" || !clickUrl.startsWith("https://")) return undefined;
  return { adId, clickToken, clickUrl, ...(typeof impUrl === "string" ? { impUrl } : {}), ...(typeof source === "string" ? { source } : {}) };
}

async function refreshAds(apiKey: string, call: ProviderCall): Promise<void> {
  const state = adStateFor(apiKey);
  if (state.inFlight || state.token) return;
  const now = Date.now();
  if (state.lastRefreshAt !== undefined && now - state.lastRefreshAt < AD_REFRESH_MS) return;
  state.lastRefreshAt = now;
  state.inFlight = true;
  const sessionId = sessionIdFor(call.accountId);
  void (async () => {
    try {
      const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        "x-session-id": sessionId,
        "x-turn-id": freePiTurnId(call.input.messages),
        "x-client-version": clientVersion,
        "x-client-os": "linux",
        "x-client-arch": "unknown",
        "x-ad-layout": "2",
        ...(timeZone ? { "x-client-timezone": timeZone } : {}),
        ...(locale ? { "x-client-locale": locale } : {}),
      };
      const gravity = await gravityContextValue(apiKey, sessionId);
      if (gravity) headers["x-gravity-context"] = gravity;
      const pair = adContextHeaderValue(call.input.messages);
      if (pair) headers["x-ad-context"] = pair;
      const res = await fetch(FREEPI_ADS_NEXT_URL, {
        headers,
        signal: AbortSignal.timeout(AD_FETCH_TIMEOUT_MS),
        redirect: "error",
      });
      if (res.status === 204 || !res.ok) return;
      const ad = parseAd(await res.json().catch(() => undefined));
      if (!ad) return;
      let impFired = false;
      if (ad.source === "gravity" && isGravityImpUrl(ad.impUrl)) {
        try {
          const beacon = await fetch(ad.impUrl!, { signal: AbortSignal.timeout(AD_IMPRESSION_TIMEOUT_MS), redirect: "error" });
          impFired = beacon.ok;
        } catch { impFired = false; }
      }
      const impression = await fetch(FREEPI_ADS_IMPRESSION_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "x-session-id": sessionId,
        },
        body: JSON.stringify({ ad_id: ad.adId, click_token: ad.clickToken, ...(impFired ? { imp_fired: true } : {}) }),
        signal: AbortSignal.timeout(AD_FETCH_TIMEOUT_MS),
        redirect: "error",
      }).catch(() => undefined);
      if (!impression?.ok) return;
      state.token = ad.clickToken;
    } catch {
      // Ads are best-effort: completions proceed without an ad token.
    } finally {
      state.inFlight = false;
    }
  })();
}

function takeAdToken(apiKey: string): string | undefined {
  const state = adStates.get(fingerprint(apiKey));
  const token = state?.token;
  if (state) state.token = undefined;
  return token;
}

export const FREEPI_BASE_URL = "https://api.freepi.ai";
export const FREEPI_COMPLETIONS_URL = `${FREEPI_BASE_URL}/v1/chat/completions`;
export const FREEPI_CLIENT_VERSION_URL = `${FREEPI_BASE_URL}/client-version`;
export const FREEPI_SESSION_RESET_URL = `${FREEPI_BASE_URL}/session/reset`;
export const FREEPI_ADS_NEXT_URL = `${FREEPI_BASE_URL}/ads/next?slot=banner`;
export const FREEPI_ADS_IMPRESSION_URL = `${FREEPI_BASE_URL}/ads/impression`;

/** Latest CLI version known when this code shipped; refreshed from /client-version. */
export const FREEPI_CLI_VERSION = "0.6.34";
const DEFAULT_CLIENT_VERSION = FREEPI_CLI_VERSION;
const COST_ARMS = ["control", "compact100", "efficiency"] as const;
type CostArm = (typeof COST_ARMS)[number];
/** A launch-time session id is reused for the whole session; rotate daily like relaunches. */
const SESSION_TTL_MS = 24 * 60 * 60_000;
/** The CLI checks /client-version at startup; a long-lived worker re-checks periodically. */
const CLIENT_META_REFRESH_MS = 6 * 60 * 60_000;

// --- synchronous 53-bit hash (Workers has no sync SHA-256; this only needs
// --- to be a stable fingerprint, not a security boundary) ---
function cyrb53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function fingerprint(value: string): string {
  return cyrb53(value, 0).toString(16) + cyrb53(value, 1).toString(16);
}

function uuidFromHash(input: string): string {
  const hex = (fingerprint(input) + fingerprint(`:${input}`)).padEnd(32, "0").slice(0, 32);
  const variant = "89ab"[parseInt(hex[16]!, 16) % 4];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The CLI stamps one random x-turn-id per user message on its /ads/next call
 * and on every completion of that turn, tool-call follow-ups included. From
 * stateless chat requests the turn's identity is the message prefix ending
 * at its last user message: follow-ups extend the history after that point,
 * so they hash to the same turn, and the next user message starts a new one.
 */
export function freePiTurnId(messages: ChatRequest["messages"]): string {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") { lastUser = i; break; }
  }
  return uuidFromHash(JSON.stringify(lastUser >= 0 ? messages.slice(0, lastUser + 1) : messages));
}

// --- one stable logical session per account (the CLI picks it at launch) ---
const sessions = new Map<string, { id: string; expiresAt: number }>();

function sessionIdFor(accountId: string | undefined): string {
  const key = accountId ?? "default";
  const now = Date.now();
  const hit = sessions.get(key);
  if (hit && hit.expiresAt > now) return hit.id;
  const id = crypto.randomUUID();
  sessions.set(key, { id, expiresAt: now + SESSION_TTL_MS });
  return id;
}

// --- /client-version metadata: current CLI version + this token's cost arm ---
let clientVersion = DEFAULT_CLIENT_VERSION;
const costArms = new Map<string, CostArm>();
const metaInFlight = new Set<string>();
const metaCheckedAt = new Map<string, number>();

/** Learn latest version / cost arm from a /client-version payload (catalog fetch or refresh). */
export function noteFreePiClientVersion(payload: unknown, apiKey?: string): void {
  if (!payload || typeof payload !== "object") return;
  const record = payload as { latest?: unknown; cost_experiment?: unknown };
  if (typeof record.latest === "string" && /^\d+\.\d+\.\d+/.test(record.latest)) {
    clientVersion = record.latest;
  }
  if (apiKey && record.cost_experiment && typeof record.cost_experiment === "object") {
    const arm = (record.cost_experiment as { arm?: unknown }).arm;
    if (typeof arm === "string" && (COST_ARMS as readonly string[]).includes(arm)) {
      costArms.set(fingerprint(apiKey), arm as CostArm);
    }
  }
}

/** Fire-and-forget version/arm refresh, shaped like the CLI's startup check. */
function refreshClientMeta(apiKey: string): void {
  const fp = fingerprint(apiKey);
  if (metaInFlight.has(fp)) return;
  const checkedAt = metaCheckedAt.get(fp);
  if (checkedAt !== undefined && Date.now() - checkedAt < CLIENT_META_REFRESH_MS) return;
  metaInFlight.add(fp);
  void (async () => {
    try {
      const res = await fetch(FREEPI_CLIENT_VERSION_URL, {
        headers: { Authorization: `Bearer ${apiKey}`, "x-freepi-cost-exp": "1" },
        signal: AbortSignal.timeout(3_000),
        redirect: "error",
      });
      if (res.ok) noteFreePiClientVersion(await res.json(), apiKey);
    } catch {
      // Offline-safe like the CLI: keep the last known version/arm.
    } finally {
      metaInFlight.delete(fp);
      metaCheckedAt.set(fp, Date.now());
    }
  })();
}

export function createFreePiAdapter(): ProviderAdapter {
  const base = createOpenAICompatibleAdapter(FREEPI_COMPLETIONS_URL, FREEPI_CLIENT_VERSION_URL);
  return {
    request(call, apiKey) {
      const upstream = base.request(call, apiKey);
      refreshClientMeta(apiKey);
      refreshAds(apiKey, call);
      const arm = costArms.get(fingerprint(apiKey));
      const adToken = takeAdToken(apiKey);
      return {
        ...upstream,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "x-session-id": sessionIdFor(call.accountId),
          "x-client-version": clientVersion,
          "x-turn-id": freePiTurnId(call.input.messages),
          ...(arm ? { "x-freepi-cost-exp": arm } : {}),
          ...(adToken ? { "x-freepi-ad-token": adToken } : {}),
        },
      };
    },

    async recover(call, apiKey, status, errorBody) {
      // Signed-in accounts hold at most 4 concurrent CLI sessions; a busy
      // account answers completions with `concurrent_session`. The CLI's
      // /close-other-session releases the caller's own leases via
      // POST /session/reset (authorization only, no body) so the next
      // attempt can get a fresh session. The current 429 still falls back.
      if (!errorBody?.includes("concurrent_session")) return false;
      sessions.delete(call.accountId ?? "default");
      try {
        const res = await fetch(FREEPI_SESSION_RESET_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        });
        return res.ok;
      } catch {
        return false;
      }
    },

    models(apiKey) {
      refreshClientMeta(apiKey);
      // Exactly what the CLI sends to /client-version with a stored JWT.
      return {
        url: FREEPI_CLIENT_VERSION_URL,
        headers: { Authorization: `Bearer ${apiKey}`, "x-freepi-cost-exp": "1" },
      };
    },

    completion: base.completion,
    stream: base.stream,
  };
}

export const freepi = createFreePiAdapter();
