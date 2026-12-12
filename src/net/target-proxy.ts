// Per-target proxy resolution: an account's encrypted proxy URL (set from
// the dashboard, migration 0018) wins over the PROVIDER_PROXIES secret map
// and DEFAULT_PROXY_URL. A stored value that fails to decrypt or parse
// logs a warning (never the URL) and falls through to the env layers.

import { decryptCredential, type EncryptedCredential } from "../credentials";
import { parseProxyUrl, resolveProxy, type ProxyConfig, type ProxyConfigSet } from "./proxy-config";

export interface ProxyTargetRef {
  account_id: string;
  secret_ref: string;
  /** Raw stored envelope JSON (or null when unset); parsed here so corrupt rows can be logged. */
  proxy?: string | null;
}

/** Parse a stored `{iv, ciphertext}` envelope; corrupt rows read as unset. */
export function parseProxyEnvelope(raw: string | null): EncryptedCredential | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const { iv, ciphertext } = parsed as { iv?: unknown; ciphertext?: unknown };
    return typeof iv === "string" && typeof ciphertext === "string" ? { iv, ciphertext } : null;
  } catch {
    return null;
  }
}

export async function resolveTargetProxy(
  env: Env,
  target: ProxyTargetRef,
  set: ProxyConfigSet | null,
): Promise<ProxyConfig | null> {
  if (target.proxy) {
    const envelope = parseProxyEnvelope(target.proxy);
    if (!envelope) {
      console.warn(JSON.stringify({ message: "account_proxy_unavailable", account_id: target.account_id }));
    } else {
      try {
        const raw = await decryptCredential(env.ADMIN_CREDENTIALS_KEY, `${target.account_id}:proxy`, envelope);
        return parseProxyUrl(raw);
      } catch {
        console.warn(JSON.stringify({ message: "account_proxy_unavailable", account_id: target.account_id }));
      }
    }
  }
  return resolveProxy(set, target.secret_ref);
}
