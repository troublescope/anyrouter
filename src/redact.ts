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
    const secrets = knownSecrets.flatMap((s) => s?.trim() ? [s, JSON.stringify(s).slice(1, -1)] : []);
    for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  out = out
    // JSON fields: "api_key": "...", "client_secret": "..."
    .replace(/"(authorization|api[_-]?key|x-api-key|access[_-]?token|client[_-]?secret|password|secret)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"[REDACTED]"')
    // URL query parameters (before assignments, so "&next=..." tails survive)
    .replace(/([?&](?:api[_-]?key|x-api-key|access[_-]?token|token|key|client[_-]?secret|password)=)[^&\s]+/gi, "$1[REDACTED]")
    // Mask the whole Authorization field, including schemes other than Bearer.
    .replace(/\b(authorization\s*[:=][ \t]*)([^\r\n]*)/gi, (_, prefix: string, value: string) =>
      `${prefix}${/^Bearer\s/i.test(value) ? "Bearer " : ""}[REDACTED]`)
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

export function redactUpstreamError(text: string, knownSecrets?: readonly (string | null | undefined)[]): string {
  let detail = text;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown } | string | null;
    if (typeof parsed === "string") detail = parsed;
    else if (typeof parsed?.error === "string") detail = parsed.error;
    else if (typeof parsed?.error?.message === "string") detail = parsed.error.message;
    else if (typeof parsed?.message === "string") detail = parsed.message;
    else detail = ""; // Don't echo arbitrary JSON fields (e.g. a gateway's request dump).
  } catch { /* Plain-text upstream error. */ }
  return redact(detail, knownSecrets).replace(/\s+/g, " ").trim().slice(0, 300);
}
