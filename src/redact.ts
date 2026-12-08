/**
 * Single redaction helper for anything upstream-derived that we log or return.
 * Masks, in order: configured secret values passed in, JSON secret fields,
 * `key: value` / `key=value` assignments, bearer/authorization values, URL
 * query secrets, and well-known provider token formats, plus email addresses.
 * Pure and synchronous — safe for hot paths.
 */
export function redact(text: string, knownSecrets?: readonly (string | null | undefined)[]): string {
  let out = text;

  // Exact configured values first (any format the admin stored).
  if (knownSecrets) {
    const secrets = knownSecrets
      .filter((s): s is string => typeof s === "string" && s.trim().length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
  }

  out = out
    // JSON fields: "api_key": "...", "client_secret": "..."
    .replace(/"(api[_-]?key|x-api-key|access[_-]?token|client[_-]?secret|password|secret)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    // URL query parameters (before assignments, so "&next=..." tails survive)
    .replace(/([?&](?:api[_-]?key|x-api-key|access[_-]?token|token|key|client[_-]?secret|password)=)[^&\s]+/gi, "$1[REDACTED]")
    // Authorization: Bearer <token> (before the generic assignment rule,
    // which would otherwise eat only the word "Bearer" and leak the token)
    .replace(/\b(authorization)(\s*[:=]\s*)Bearer\s+[^\s,;"']+/gi, "$1$2Bearer [REDACTED]")
    // Bearer tokens
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]")
    // Header / assignment style: x-api-key: ..., api_key=..., client_secret = ...
    .replace(/\b(x-api-key|api[_-]?key|access[_-]?token|client[_-]?secret|password)\b(\s*[:=]\s*)[^\s,;"'&]+/gi, "$1$2[REDACTED]")
    // Well-known token formats
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|(?:sk|xai|nvapi|gsk|pplx|r8|hf)_[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]")
    .replace(/\bar_[0-9a-f]{16,}\b/gi, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    // Email addresses (pre-existing log hygiene)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");

  return out;
}
