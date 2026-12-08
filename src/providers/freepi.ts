import { createOpenAICompatibleAdapter } from "./openai";
import type { ChatRequest } from "../api/chat-schema";
import type { ProviderAdapter } from "./types";

/**
 * FreePi requests shaped exactly like the official free-pi CLI's.
 *
 * On every completion the CLI (src/provider.ts buildProviderConfig +
 * src/vendor/pi-ads/turn.ts + src/cost-experiment.ts) sends:
 *   Authorization: Bearer <jwt>
 *   x-session-id: <uuid chosen once per pi session at launch>
 *   x-client-version: <CLI version, e.g. "0.6.32">
 *   x-turn-id: <uuid per user message, shared by its tool-call follow-ups>
 *   x-freepi-cost-exp: <cost A/B arm>        (only when the server assigned one)
 *   x-ad-context: none                       (only in ad opt-out mode)
 * plus Content-Type/Accept from its HTTP layer (added by execute.ts).
 *
 * This proxy renders no ads, so — like a CLI run with ad context off
 * (<adOptOutHeaders>, FREEPI_NO_GRAVITY_PIXEL=1 or no current consent) — it
 * always sends `x-ad-context: none` and never an `x-freepi-ad-token`: there
 * is no rendered ad whose click_token could honestly be presented. The
 * /ads/next-only headers (x-client-os/arch/timezone/locale, x-ad-layout,
 * x-gravity-context) are likewise not completion headers and are not sent.
 */

export const FREEPI_BASE_URL = "https://api.freepi.ai";
export const FREEPI_COMPLETIONS_URL = `${FREEPI_BASE_URL}/v1/chat/completions`;
export const FREEPI_CLIENT_VERSION_URL = `${FREEPI_BASE_URL}/client-version`;
export const FREEPI_SESSION_RESET_URL = `${FREEPI_BASE_URL}/session/reset`;

/** Latest CLI version known when this code shipped; refreshed from /client-version. */
const DEFAULT_CLIENT_VERSION = "0.6.32";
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
      const arm = costArms.get(fingerprint(apiKey));
      return {
        ...upstream,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "x-session-id": sessionIdFor(call.accountId),
          "x-client-version": clientVersion,
          "x-turn-id": freePiTurnId(call.input.messages),
          "x-ad-context": "none",
          ...(arm ? { "x-freepi-cost-exp": arm } : {}),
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
