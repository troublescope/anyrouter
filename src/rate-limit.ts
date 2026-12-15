/**
 * KV-backed rate limiting (no isolate memory, so limits hold across workers).
 *
 * Fixed-window counters for per-API-key request limits, and a failed-attempt
 * lockout for admin Basic auth. KV is eventually consistent, so counters are
 * approximate under heavy concurrency — acceptable for abuse limiting, and all
 * helpers fail open (with the caller logging) if KV itself errors.
 */

import { counted } from './operations';

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export const API_KEY_RATE_LIMIT_PER_MINUTE = 300;

/** Per-router-key limit, tunable via the RATE_LIMIT_RPM var (wrangler.toml). */
export function apiKeyRateLimitPerMinute(env?: { RATE_LIMIT_RPM?: string | null }): number {
  const raw = Number(env?.RATE_LIMIT_RPM);
  return Number.isInteger(raw) && raw >= 1 && raw <= 1_000_000
    ? raw
    : API_KEY_RATE_LIMIT_PER_MINUTE;
}

export interface FixedWindowVerdict {
  allowed: boolean;
  retryAfterSeconds: number;
}

export async function checkFixedWindow(
  kv: KvLike,
  bucketKey: string,
  limit: number,
  windowMs = 60_000,
): Promise<FixedWindowVerdict> {
  const now = Date.now();
  const windowIndex = Math.floor(now / windowMs);
  const key = `ratelimit:fixed:${bucketKey}:${windowIndex}`;
  let count = 0;
  try {
    count = Number.parseInt((await counted('kvReads',kv.get(key))) ?? "0", 10) || 0;
    count += 1;
    // KV minimum TTL is 60s; the window index in the key makes overlap harmless.
    const ttlSeconds = Math.max(60, Math.ceil((windowMs - (now % windowMs)) / 1000));
    await counted('kvWrites',kv.put(key, String(count), { expirationTtl: ttlSeconds }));
  } catch {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (count <= limit) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil((windowMs - (now % windowMs)) / 1000)),
  };
}

// ------------------------------------------------------------ admin lockout
export const ADMIN_MAX_FAILED_ATTEMPTS = 5;
export const ADMIN_LOCKOUT_MS = 15 * 60_000;

interface AdminAuthState {
  fails: number;
  lockedUntil: number;
  expiresAt: number;
}

function adminAuthKey(clientIp: string): string {
  const safe = clientIp.replace(/[^A-Za-z0-9.:-]/g, "_").slice(0, 128) || "unknown";
  return `ratelimit:admin-auth:${safe}`;
}

async function readAdminAuthState(kv: KvLike, clientIp: string): Promise<AdminAuthState> {
  try {
    const raw = await counted('kvReads',kv.get(adminAuthKey(clientIp)));
    if (!raw) return { fails: 0, lockedUntil: 0, expiresAt: 0 };
    const parsed = JSON.parse(raw) as Partial<AdminAuthState>;
    const state = {
      fails: Number(parsed.fails) || 0,
      lockedUntil: Number(parsed.lockedUntil) || 0,
      expiresAt: Number(parsed.expiresAt) || 0,
    };
    return state.expiresAt > Date.now() ? state : { fails: 0, lockedUntil: 0, expiresAt: 0 };
  } catch {
    return { fails: 0, lockedUntil: 0, expiresAt: 0 };
  }
}

/** Epoch ms until which this client is locked out, or 0 when not locked. */
export async function adminAuthLockedUntil(kv: KvLike, clientIp: string): Promise<number> {
  const state = await readAdminAuthState(kv, clientIp);
  return state.lockedUntil > Date.now() ? state.lockedUntil : 0;
}

export async function recordAdminAuthFailure(kv: KvLike, clientIp: string): Promise<void> {
  const now = Date.now();
  const state = await readAdminAuthState(kv, clientIp);
  const fails = state.fails + 1;
  const lockedUntil = fails >= ADMIN_MAX_FAILED_ATTEMPTS ? now + ADMIN_LOCKOUT_MS : state.lockedUntil;
  const next: AdminAuthState = { fails, lockedUntil, expiresAt: now + ADMIN_LOCKOUT_MS };
  try {
    await counted('kvWrites',kv.put(adminAuthKey(clientIp), JSON.stringify(next), {
      expirationTtl: Math.ceil(ADMIN_LOCKOUT_MS / 1000),
    }));
  } catch {
    // Fail open: lockout is defence-in-depth on top of the password check.
  }
}

export async function clearAdminAuthFailures(kv: KvLike, clientIp: string): Promise<void> {
  try {
    await counted('kvDeletes',kv.delete(adminAuthKey(clientIp)));
  } catch {
    // Best effort only.
  }
}
