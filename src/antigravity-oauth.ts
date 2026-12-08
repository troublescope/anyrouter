/**
 * Google OAuth for the Antigravity IDE client (authorization_code flow),
 * mirroring 9Router's `src/lib/oauth/providers/antigravity.js` +
 * `services/antigravity.js`. The client id is the public desktop OAuth
 * client shipped with Antigravity itself. The client secret is read ONLY
 * from the ANTIGRAVITY_CLIENT_SECRET env binding (wrangler secret) passed in
 * by callers that hold `env`, falling back to process.env for local Node
 * runs; there is no hardcoded fallback, and a missing secret fails clearly.
 * Google accepts the loopback redirect below.
 */
export const ANTIGRAVITY_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

export interface AntigravitySecretEnv {
  ANTIGRAVITY_CLIENT_SECRET?: string;
}

export function resolveAntigravityClientSecret(env?: AntigravitySecretEnv): string {
  const secret = env?.ANTIGRAVITY_CLIENT_SECRET ?? process.env.ANTIGRAVITY_CLIENT_SECRET;
  if (!secret?.trim()) {
    throw new Error(
      "ANTIGRAVITY_CLIENT_SECRET secret is not configured; " +
      "set it with `wrangler secret put ANTIGRAVITY_CLIENT_SECRET` (only needed for Antigravity accounts)",
    );
  }
  return secret.trim();
}
export const ANTIGRAVITY_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo";
export const ANTIGRAVITY_LOAD_CODE_ASSIST_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
export const ANTIGRAVITY_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
] as const;

/** Antigravity IDE identity (Hub client fingerprint, darwin/arm64 — host-independent). */
export const ANTIGRAVITY_IDE_VERSION = "2.33.0";
export const ANTIGRAVITY_USER_AGENT = `antigravity/hub/${ANTIGRAVITY_IDE_VERSION} darwin/arm64`;
/** Numeric enum metadata matching the Antigravity binary's ClientMetadata. */
export const ANTIGRAVITY_CLIENT_METADATA = { ideType: 9, platform: 2, pluginType: 2 } as const;

export interface AntigravityTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
  email?: string;
  projectId?: string;
}

/** The loopback redirect registered for this OAuth client; keep in sync with the admin login flow. */
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/callback";

export function buildAntigravityAuthUrl(redirectUri: string, state: string, codeChallenge?: string): string {
  const params = new URLSearchParams({
    client_id: ANTIGRAVITY_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: ANTIGRAVITY_SCOPES.join(" "),
    state,
    access_type: "offline",
    prompt: "consent",
    ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
  });
  return `${ANTIGRAVITY_AUTHORIZE_URL}?${params.toString()}`;
}

export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return { verifier, challenge };
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(body: URLSearchParams, timeoutMs = 15_000): Promise<GoogleTokenResponse> {
  const res = await fetch(ANTIGRAVITY_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  return (await res.json().catch(() => ({}))) as GoogleTokenResponse;
}

export async function exchangeAntigravityCode(
  code: string,
  redirectUri: string,
  codeVerifier?: string,
  env?: AntigravitySecretEnv,
): Promise<AntigravityTokens> {
  const tokens = await tokenRequest(new URLSearchParams({
    grant_type: "authorization_code",
    client_id: ANTIGRAVITY_CLIENT_ID,
    client_secret: resolveAntigravityClientSecret(env),
    code,
    redirect_uri: redirectUri,
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  }));
  if (!tokens.access_token) {
    throw new Error(tokens.error_description || tokens.error || "token exchange failed");
  }
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
  };
}

/** Refresh an access token (same endpoint/credentials as the code exchange). */
export async function refreshAntigravityToken(refreshToken: string, env?: AntigravitySecretEnv): Promise<AntigravityTokens | null> {
  // Resolved outside the try below so a missing secret fails clearly
  // instead of looking like a transient refresh failure.
  const clientSecret = resolveAntigravityClientSecret(env);
  try {
    const tokens = await tokenRequest(new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: ANTIGRAVITY_CLIENT_ID,
      client_secret: clientSecret,
    }));
    if (!tokens.access_token) return null;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? refreshToken,
      expiresIn: tokens.expires_in,
      scope: tokens.scope,
    };
  } catch {
    return null;
  }
}

function projectIdOf(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const project = (data as { cloudaicompanionProject?: unknown }).cloudaicompanionProject;
  if (typeof project === "string" && project.trim()) return project.trim();
  if (project && typeof project === "object") {
    const id = (project as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return undefined;
}

function defaultTierOf(data: unknown): string {
  if (data && typeof data === "object") {
    const tiers = (data as { allowedTiers?: unknown }).allowedTiers;
    if (Array.isArray(tiers)) {
      for (const tier of tiers) {
        if (tier && typeof tier === "object" && (tier as { isDefault?: unknown }).isDefault) {
          const id = (tier as { id?: unknown }).id;
          if (typeof id === "string" && id.trim()) return id.trim();
        }
      }
    }
  }
  return "legacy-tier";
}

/**
 * Post-login discovery (9Router postExchange): userinfo email + Code Assist
 * project/tier. Onboarding is fire-and-forget and must never block the save.
 */
export async function discoverAntigravityAccount(accessToken: string): Promise<{ email?: string; projectId?: string }> {
  const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_USER_AGENT };
  let email: string | undefined;
  try {
    const res = await fetch(`${ANTIGRAVITY_USERINFO_URL}?alt=json`, {
      headers: { Authorization: `Bearer ${accessToken}`, "x-request-source": "local" },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (res.ok) {
      const info = (await res.json().catch(() => ({}))) as { email?: unknown };
      if (typeof info.email === "string") email = info.email;
    }
  } catch { /* optional */ }

  let projectId: string | undefined;
  let tierId = "legacy-tier";
  try {
    const res = await fetch(ANTIGRAVITY_LOAD_CODE_ASSIST_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ metadata: ANTIGRAVITY_CLIENT_METADATA }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (res.ok) {
      const data: unknown = await res.json().catch(() => null);
      projectId = projectIdOf(data);
      tierId = defaultTierOf(data);
    }
  } catch { /* optional */ }

  if (projectId) {
    // Fire-and-forget onboarding; a detached worker may drop it, harmless either way.
    void (async () => {
      for (let i = 0; i < 10; i++) {
        try {
          const res = await fetch("https://cloudcode-pa.googleapis.com/v1internal:onboardUser", {
            method: "POST",
            headers,
            body: JSON.stringify({ tierId, metadata: ANTIGRAVITY_CLIENT_METADATA }),
            signal: AbortSignal.timeout(10_000),
            redirect: "error",
          });
          if (res.ok) {
            const result = (await res.json().catch(() => ({}))) as { done?: unknown };
            if (result.done === true) break;
          }
        } catch { break; }
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    })().catch(() => {});
  }
  return { email, projectId };
}
