import type { MiddlewareHandler } from "hono";
import { errorResponse } from "../api/errors";
import { adminAuthLockedUntil, clearAdminAuthFailures, recordAdminAuthFailure } from "../rate-limit";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const REALM_HEADER = 'Basic realm="Anyrouter Admin", charset="UTF-8"';

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  return crypto.subtle.timingSafeEqual(leftDigest, rightDigest);
}

function parseBasicAuth(header: string | undefined): { username: string; password: string } | null {
  if (!header || header.length > 4_096) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  try {
    const raw = atob(match[1]);
    const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
    const decoded = decoder.decode(bytes);
    const separator = decoded.indexOf(":");
    if (separator === -1) return null;
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

function unauthorized() {
  const response = errorResponse(401, "auth_required", "Admin authentication is required");
  response.headers.set("WWW-Authenticate", REALM_HEADER);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export const protectAdmin: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const expectedPassword = c.env.ADMIN_PASSWORD;
  if (!expectedPassword) {
    return errorResponse(503, "auth_not_configured", "Configure ADMIN_PASSWORD before opening the admin dashboard");
  }
  const expectedUsername = c.env.ADMIN_USERNAME?.trim() || "admin";

  // Lockout after repeated failed attempts (KV-backed, per client IP). The
  // counter is only incremented for presented-but-invalid credentials, and
  // cleared on success below. Comparison itself stays constant-time.
  const clientIp = c.req.header("CF-Connecting-IP") ?? "unknown";
  const lockedUntil = await adminAuthLockedUntil(c.env.SEARCH_CACHE, clientIp);
  if (lockedUntil > Date.now()) {
    return errorResponse(429, "auth_locked_out", "Too many failed admin sign-in attempts; try again later", {
      headers: { "Retry-After": String(Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000))) },
    });
  }

  const credentials = parseBasicAuth(c.req.header("Authorization"));
  if (!credentials) return unauthorized();

  const [usernameOk, passwordOk] = await Promise.all([
    constantTimeEqual(credentials.username, expectedUsername),
    constantTimeEqual(credentials.password, expectedPassword),
  ]);
  if (!usernameOk || !passwordOk) {
    await recordAdminAuthFailure(c.env.SEARCH_CACHE, clientIp);
    return unauthorized();
  }
  await clearAdminAuthFailures(c.env.SEARCH_CACHE, clientIp);

  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    // The browser sets Origin. Mutations never accept cross-origin forms or CORS requests.
    if (c.req.header("Origin") !== new URL(c.req.url).origin) {
      return errorResponse(403, "invalid_origin", "Admin mutations must come from the dashboard origin");
    }
    if (method !== "DELETE" && c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return errorResponse(415, "invalid_content_type", "Use application/json for admin mutations");
    }
  }

  await next();
  // SHA-256 of the inline theme bootstrap in admin/index.html, including whitespace.
  c.header("Content-Security-Policy", "default-src 'none'; script-src 'self' 'sha256-ASAuP7liK+zOo6UvNErxnwDvOd9Wx8kLpf0QDvwUWMo='; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
};
