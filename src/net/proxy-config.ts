// Per-account proxy egress configuration, ported from Floway's proxy
// support and reduced to its operator surface: a secret JSON map from
// provider `secret_ref` to a proxy URL (mirroring PROVIDER_API_KEYS), plus
// an optional DEFAULT_PROXY_URL var for accounts without an entry.
//
// Supported URLs:
//   http://[user:pass@]host:port        HTTP CONNECT proxy
//   https://[user:pass@]host:port       HTTP CONNECT over TLS to the proxy
//   socks5://[user:pass@]host:port      SOCKS5 (no-auth or user/pass)
//   socks5h://...                       same; hostname resolution at the proxy
//   trojan://password@host:port?sni=name&allowInsecure=1

import { normalizeDialHost } from "./duplex";

export type ProxyConfig =
  | { kind: "http"; host: string; port: number; tls: boolean; username?: string; password?: string }
  | { kind: "socks5"; host: string; port: number; username?: string; password?: string }
  | { kind: "trojan"; host: string; port: number; password: string; sni?: string; allowInsecure?: boolean };

export class ProxyConfigError extends Error {}

export interface ProxyConfigSet {
  bySecretRef: ReadonlyMap<string, ProxyConfig>;
  defaultProxy: ProxyConfig | null;
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function portOf(url: URL, fallback: number, scheme: string): number {
  const port = url.port ? Number(url.port) : fallback;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ProxyConfigError(`Invalid port in ${scheme} proxy URL`);
  }
  return port;
}

export function parseProxyUrl(raw: string): ProxyConfig {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProxyConfigError("Proxy URL is not a valid URL");
  }
  const host = normalizeDialHost(url.hostname);
  if (!host) throw new ProxyConfigError("Proxy URL has no host");
  const username = url.username ? decoded(url.username) : undefined;
  const password = url.password ? decoded(url.password) : undefined;
  switch (url.protocol) {
    case "http:":
      return { kind: "http", host, port: portOf(url, 80, "http"), tls: false, username, password };
    case "https:":
      return { kind: "http", host, port: portOf(url, 443, "https"), tls: true, username, password };
    case "socks5:":
    case "socks5h:":
      return { kind: "socks5", host, port: portOf(url, 1080, "socks5"), username, password };
    case "trojan:": {
      if (!username) throw new ProxyConfigError("Trojan proxy URL needs the password as the userinfo");
      const allowInsecure = url.searchParams.get("allowInsecure");
      return {
        kind: "trojan",
        host,
        port: portOf(url, 443, "trojan"),
        password: username,
        sni: url.searchParams.get("sni") || undefined,
        allowInsecure: allowInsecure === "1" || allowInsecure === "true" ? true : undefined,
      };
    }
    default:
      throw new ProxyConfigError(`Unsupported proxy scheme ${url.protocol}; use http, https, socks5, or trojan`);
  }
}

/** Log-safe identity of a proxy: kind and endpoint only, never credentials. */
export function proxyLabel(config: ProxyConfig): string {
  return `${config.kind}://${config.host}:${config.port}`;
}

// The secret is static per isolate; memoize the parsed map by its source
// string, mirroring readProviderKeys but without the credential cache.
let cached: { source: string; value: ProxyConfigSet } | undefined;

export function readProxyConfig(env: { PROVIDER_PROXIES?: string; DEFAULT_PROXY_URL?: string }): ProxyConfigSet {
  const source = `${env.PROVIDER_PROXIES ?? ""}\n${env.DEFAULT_PROXY_URL ?? ""}`;
  if (cached?.source === source) return cached.value;
  const bySecretRef = new Map<string, ProxyConfig>();
  if (env.PROVIDER_PROXIES?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.PROVIDER_PROXIES);
    } catch {
      throw new ProxyConfigError("PROVIDER_PROXIES is not valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProxyConfigError("PROVIDER_PROXIES must be a JSON object map of secret_ref to proxy URL");
    }
    for (const [ref, value] of Object.entries(parsed)) {
      if (typeof value !== "string") throw new ProxyConfigError(`PROVIDER_PROXIES entry for ${ref} is not a string`);
      if (value.trim()) bySecretRef.set(ref, parseProxyUrl(value));
    }
  }
  const defaultProxy = env.DEFAULT_PROXY_URL?.trim() ? parseProxyUrl(env.DEFAULT_PROXY_URL) : null;
  const value: ProxyConfigSet = { bySecretRef, defaultProxy };
  cached = { source, value };
  return value;
}

/** The proxy for an account: its secret_ref entry, else the default, else direct. */
export function resolveProxy(set: ProxyConfigSet | null, secretRef: string): ProxyConfig | null {
  if (!set) return null;
  return set.bySecretRef.get(secretRef) ?? set.defaultProxy;
}
