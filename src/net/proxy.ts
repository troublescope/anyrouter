// Proxy dialers + the proxied fetch orchestrator. Ported from Floway's
// @floway-dev/proxy (HTTP CONNECT, SOCKS5, trojan), reduced to the three
// dialers and only what provider egress needs: dial the proxy, tunnel to
// the upstream, upgrade to TLS when the upstream is HTTPS, then run one
// HTTP/1.1 request on the plaintext stream.
//
// Stream ownership invariant (as in Floway): after the handshake, leftover
// inbound bytes are prepended to the readable by the dialer; trojan's
// header is an outbound prefix that must be written ahead of the inner
// ClientHello so it lands in the first outer TLS record.

import { sha224 } from "@noble/hashes/sha2";

import {
  concatBytes,
  copyBytes,
  formatDialHost,
  normalizeDialHost,
  utf8Bytes,
  type DialedSocket,
  type DuplexStream,
  type SocketDial,
} from "./duplex";
import { fetchOnStream } from "./http-stream";
import type { ProxyConfig } from "./proxy-config";

export type ProxyDialStage = "dial" | "handshake" | "outer-tls" | "inner-tls";
export class ProxyDialError extends Error {
  constructor(message: string, readonly stage: ProxyDialStage, options?: { cause?: unknown }) {
    super(message);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

interface DialResult {
  stream: DuplexStream;
  outboundPrefix?: Uint8Array;
  close(): Promise<void>;
}

interface Target { host: string; port: number }

const MAX_HANDSHAKE_HEAD = 16 * 1024;

/// Buffered exact reader over a socket reader, keeping leftover bytes for
/// the post-handshake stream.
class BufferedReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private done = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async fill(): Promise<boolean> {
    if (this.done) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    this.buffer = this.buffer.byteLength ? concatBytes(this.buffer, value) : value;
    return true;
  }

  async expect(n: number): Promise<Uint8Array> {
    while (this.buffer.byteLength < n) {
      if (!(await this.fill())) throw new ProxyDialError(`unexpected EOF, want ${n} got ${this.buffer.byteLength}`, "handshake");
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async readUntilHeadEnd(): Promise<Uint8Array> {
    for (;;) {
      const end = findDoubleCrlf(this.buffer);
      if (end !== undefined) {
        const head = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end + 4);
        return head;
      }
      if (this.buffer.byteLength > MAX_HANDSHAKE_HEAD) throw new ProxyDialError("proxy handshake head too large", "handshake");
      if (!(await this.fill())) throw new ProxyDialError("proxy closed during handshake", "handshake");
    }
  }

  /** The post-handshake readable: buffered leftover first, then the socket reader (same lock). */
  takeReadable(): ReadableStream<Uint8Array> {
    const reader = this.reader;
    let leftover = this.buffer;
    this.buffer = new Uint8Array(0);
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (leftover.byteLength) {
            const chunk = leftover;
            leftover = new Uint8Array(0);
            controller.enqueue(chunk);
            return;
          }
          const { value, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
  }
}

function findDoubleCrlf(buffer: Uint8Array): number | undefined {
  for (let i = 0; i + 3 < buffer.length; i++) {
    if (buffer[i] === 13 && buffer[i + 1] === 10 && buffer[i + 2] === 13 && buffer[i + 3] === 10) return i;
  }
  return undefined;
}

async function connectOrDialError(
  dialer: SocketDial, host: string, port: number, opts?: { tls?: boolean; signal?: AbortSignal },
): Promise<DialedSocket> {
  try {
    return await dialer.connect(host, port, opts);
  } catch (cause) {
    if (cause instanceof ProxyDialError) throw cause;
    throw new ProxyDialError(`dial ${host}:${port} failed`, "dial", { cause });
  }
}

async function dialHttpConnect(config: Extract<ProxyConfig, { kind: "http" }>, target: Target, dialer: SocketDial, signal?: AbortSignal): Promise<DialResult> {
  const socket = await connectOrDialError(dialer, config.host, config.port, { tls: config.tls, signal });
  try {
    const writer = socket.writable.getWriter();
    const lines = [
      `CONNECT ${formatDialHost(target.host)}:${target.port} HTTP/1.1`,
      `Host: ${formatDialHost(target.host)}:${target.port}`,
      "Proxy-Connection: close",
    ];
    if (config.username !== undefined) {
      const credentials = utf8Bytes(`${config.username}:${config.password ?? ""}`);
      let binary = "";
      for (const byte of credentials) binary += String.fromCharCode(byte);
      lines.push(`Proxy-Authorization: Basic ${btoa(binary)}`);
    }
    await writer.write(utf8Bytes(`${lines.join("\r\n")}\r\n\r\n`));
    writer.releaseLock();

    const buffered = new BufferedReader(socket.readable.getReader());
    const head = new TextDecoder("iso-8859-1").decode(await buffered.readUntilHeadEnd());
    const status = /^HTTP\/1\.[01] (\d{3})\b/.exec(head.split("\r\n", 1)[0] ?? "")?.[1];
    if (status === undefined || Number(status) < 200 || Number(status) >= 300) {
      throw new ProxyDialError(`HTTP CONNECT failed with status ${status ?? "unknown"}`, "handshake");
    }
    return {
      stream: { readable: buffered.takeReadable(), writable: socket.writable },
      close: () => socket.close(),
    };
  } catch (error) {
    await socket.close().catch(() => {});
    throw error instanceof ProxyDialError ? error : new ProxyDialError("HTTP CONNECT handshake failed", "handshake", { cause: error });
  }
}

function encodeAtypAddress(host: string): Uint8Array {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.every((p) => p >= 0 && p <= 255)) return new Uint8Array([0x01, ...parts]);
  }
  // Domain form (also for IPv6 literals: SOCKS servers resolve the literal
  // string the same way). Floway expands IPv6 to bytes; the domain form is
  // accepted by mainstream servers and keeps this port small.
  const domain = utf8Bytes(host);
  if (domain.byteLength > 255) throw new ProxyDialError("target host too long for SOCKS5", "handshake");
  return concatBytes(new Uint8Array([0x03, domain.byteLength]), domain);
}

/** Build a SOCKS5 CONNECT request frame (VER|CMD|RSV|ATYP+addr|port[BE]). Exported for tests. */
export function buildSocks5ConnectRequest(host: string, port: number): Uint8Array {
  const addr = encodeAtypAddress(host);
  const out = new Uint8Array(3 + addr.byteLength + 2);
  out[0] = 0x05; out[1] = 0x01; out[2] = 0x00;
  out.set(addr, 3);
  out[3 + addr.byteLength] = (port >> 8) & 0xff;
  out[3 + addr.byteLength + 1] = port & 0xff;
  return out;
}

async function dialSocks5(config: Extract<ProxyConfig, { kind: "socks5" }>, target: Target, dialer: SocketDial, signal?: AbortSignal): Promise<DialResult> {
  const socket = await connectOrDialError(dialer, config.host, config.port, { signal });
  try {
    const buffered = new BufferedReader(socket.readable.getReader());
    const writer = socket.writable.getWriter();
    const auth = config.username !== undefined ? { username: config.username, password: config.password ?? "" } : undefined;
    await writer.write(new Uint8Array(auth ? [0x05, 2, 0x00, 0x02] : [0x05, 1, 0x00]));
    const selection = await buffered.expect(2);
    if (selection[0] !== 0x05) throw new ProxyDialError(`SOCKS5 bad version in method-select: ${selection[0]}`, "handshake");
    if (selection[1] === 0xff) throw new ProxyDialError("SOCKS5 no acceptable methods", "handshake");
    if (selection[1] === 0x02) {
      if (!auth) throw new ProxyDialError("SOCKS5 server demanded user/pass but none configured", "handshake");
      const u = utf8Bytes(auth.username);
      const p = utf8Bytes(auth.password);
      if (u.byteLength > 255 || p.byteLength > 255) throw new ProxyDialError("SOCKS5 credentials too long", "handshake");
      const frame = new Uint8Array(3 + u.byteLength + p.byteLength);
      let off = 0;
      frame[off++] = 0x01;
      frame[off++] = u.byteLength;
      frame.set(u, off); off += u.byteLength;
      frame[off++] = p.byteLength;
      frame.set(p, off);
      await writer.write(frame);
      const reply = await buffered.expect(2);
      if (reply[0] !== 0x01 || reply[1] !== 0x00) throw new ProxyDialError(`SOCKS5 auth failed status=${reply[1]}`, "handshake");
    } else if (selection[1] !== 0x00) {
      throw new ProxyDialError(`SOCKS5 unexpected method: ${selection[1]}`, "handshake");
    }
    await writer.write(buildSocks5ConnectRequest(target.host, target.port));
    writer.releaseLock();

    const head = await buffered.expect(4);
    if (head[0] !== 0x05) throw new ProxyDialError(`SOCKS5 reply bad version: ${head[0]}`, "handshake");
    if (head[1] !== 0x00) throw new ProxyDialError(`SOCKS5 connect failed status=${head[1]}`, "handshake");
    if (head[2] !== 0x00) throw new ProxyDialError("SOCKS5 reply RSV byte non-zero", "handshake");
    let bndLength = 0;
    if (head[3] === 0x01) bndLength = 4;
    else if (head[3] === 0x04) bndLength = 16;
    else if (head[3] === 0x03) bndLength = (await buffered.expect(1))[0] ?? 0;
    else throw new ProxyDialError(`SOCKS5 reply unknown ATYP: ${head[3]}`, "handshake");
    await buffered.expect(bndLength + 2);

    return {
      stream: { readable: buffered.takeReadable(), writable: socket.writable },
      close: () => socket.close(),
    };
  } catch (error) {
    await socket.close().catch(() => {});
    throw error instanceof ProxyDialError ? error : new ProxyDialError("SOCKS5 handshake failed", "handshake", { cause: error });
  }
}

function trojanHeader(password: string, target: Target): Uint8Array {
  let hex = "";
  for (const byte of sha224(utf8Bytes(password))) hex += byte.toString(16).padStart(2, "0");
  const addr = encodeAtypAddress(target.host);
  const port = new Uint8Array([(target.port >> 8) & 0xff, target.port & 0xff]);
  return concatBytes(utf8Bytes(`${hex}\r\n`), new Uint8Array([0x01]), addr, port, utf8Bytes("\r\n"));
}

async function dialTrojan(config: Extract<ProxyConfig, { kind: "trojan" }>, target: Target, dialer: SocketDial, signal?: AbortSignal): Promise<DialResult> {
  const socket = await connectOrDialError(dialer, config.host, config.port, { signal });
  try {
    const outer = await dialer.startTls(socket, {
      host: config.sni ?? config.host,
      insecure: config.allowInsecure,
      signal,
    }).catch((cause) => { throw new ProxyDialError("outer TLS handshake to trojan server failed", "outer-tls", { cause }); });
    return { stream: outer, outboundPrefix: trojanHeader(config.password, target), close: () => socket.close() };
  } catch (error) {
    await socket.close().catch(() => {});
    throw error;
  }
}

export interface ProxiedFetchInit {
  method: string;
  headers: Headers;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

export async function runProxiedFetch(
  rawUrl: string,
  init: ProxiedFetchInit,
  proxy: ProxyConfig,
  dialer: SocketDial,
): Promise<Response> {
  const url = new URL(rawUrl);
  const tls = url.protocol === "https:";
  if (!tls && url.protocol !== "http:") throw new ProxyDialError(`unsupported upstream scheme ${url.protocol}`, "dial");
  const target: Target = {
    host: normalizeDialHost(url.hostname),
    port: url.port ? Number(url.port) : tls ? 443 : 80,
  };
  const signal = init.signal;
  const dialed = proxy.kind === "http"
    ? await dialHttpConnect(proxy, target, dialer, signal)
    : proxy.kind === "socks5"
      ? await dialSocks5(proxy, target, dialer, signal)
      : await dialTrojan(proxy, target, dialer, signal);

  let closeOnce: (() => Promise<void>) | null = async () => { await dialed.close().catch(() => {}); };
  const close = async (): Promise<void> => {
    const run = closeOnce;
    closeOnce = null;
    if (run) await run();
  };
  const onAbort = (): void => { void close(); };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let stream: DuplexStream = dialed.stream;
    if (tls) {
      try {
        stream = await dialer.startTls(stream, { host: target.host, prefix: dialed.outboundPrefix, signal });
      } catch (cause) {
        if (cause instanceof ProxyDialError) throw cause;
        throw new ProxyDialError("inner TLS handshake to upstream failed", "inner-tls", { cause });
      }
    }
    const headers: [string, string][] = [];
    init.headers.forEach((value, name) => { headers.push([name, value]); });
    if (!headers.some(([name]) => name.toLowerCase() === "host")) {
      const defaultPort = tls ? 443 : 80;
      headers.unshift(["Host", target.port === defaultPort ? formatDialHost(target.host) : `${formatDialHost(target.host)}:${target.port}`]);
    }
    const body = init.body === undefined ? undefined
      : typeof init.body === "string" ? utf8Bytes(init.body)
      : init.body;
    let response = await fetchOnStream(
      stream,
      { method: init.method, path: `${url.pathname}${url.search}`, headers, body },
      tls ? undefined : dialed.outboundPrefix,
    );
    signal?.removeEventListener("abort", onAbort);
    if (response.body) {
      const reader = response.body.getReader();
      const bodyStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) {
              controller.close();
              await close();
            } else controller.enqueue(value);
          } catch (error) {
            controller.error(error);
            await close();
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => {});
          await close();
        },
      });
      response = new Response(bodyStream, { status: response.status, statusText: response.statusText, headers: response.headers });
    } else {
      await close();
    }
    return response;
  } catch (error) {
    signal?.removeEventListener("abort", onAbort);
    await close();
    throw error;
  }
}

/** A fetch-shaped transport that dials through `proxy`, for executeProvider. */
export function createProxyTransport(proxy: ProxyConfig, dialer: SocketDial) {
  return (url: string, init: ProxiedFetchInit): Promise<Response> => runProxiedFetch(url, init, proxy, dialer);
}

/**
 * Proxy transport with direct-fetch fallback for dial-stage failures: a
 * proxy that is unreachable or whose handshake/TLS fails has not sent any
 * request bytes yet, so retrying direct preserves availability without
 * risking a duplicated upstream call. Failures after that point (writing
 * the request, reading the response) propagate as upstream errors.
 */
export function createFailoverProxyTransport(
  proxy: ProxyConfig,
  dialer: SocketDial,
  onDialFailure: (stage: ProxyDialStage) => void,
) {
  const proxied = createProxyTransport(proxy, dialer);
  return async (url: string, init: ProxiedFetchInit): Promise<Response> => {
    try {
      return await proxied(url, init);
    } catch (error) {
      if (!(error instanceof ProxyDialError)) throw error;
      onDialFailure(error.stage);
      return fetch(url, { ...init, redirect: "error" });
    }
  };
}
