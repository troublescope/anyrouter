// Byte-stream transport contracts shared by the proxy/TLS stack.
// Ported from Floway's @floway-dev/http + @floway-dev/platform socket-dial
// surface, reduced to what provider egress through a proxy needs.

/** A duplex byte transport. Both halves are owned by the caller. */
export interface DuplexStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface DialedSocket extends DuplexStream {
  close(): Promise<void>;
}

export interface TlsUpgradeOptions {
  /** Peer identity: sent as SNI and used for certificate verification. */
  host: string;
  alpn?: string[] | undefined;
  /** Accept any certificate (self-signed proxy leaves only, e.g. trojan). */
  insecure?: boolean | undefined;
  /**
   * Bytes that must reach the peer immediately before the ClientHello, as
   * plaintext on this transport (trojan's request header coalesced into the
   * first record headed for the upstream).
   */
  prefix?: Uint8Array | undefined;
  signal?: AbortSignal | undefined;
}

export interface SocketDial {
  connect(host: string, port: number, opts?: { tls?: boolean; signal?: AbortSignal }): Promise<DialedSocket>;
  /** Wrap an established duplex in TLS. REALITY-style custom hellos never reach this. */
  startTls(transport: DuplexStream, opts: TlsUpgradeOptions): Promise<DuplexStream>;
}

/** WHATWG URL keeps the `[...]` envelope around IPv6 literals; TCP APIs want it bare. */
export function normalizeDialHost(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function formatDialHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Copy into a fresh ArrayBuffer so enqueued chunks never share mutable state with the producer. */
export function copyBytes(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(typeof reason === "string" ? reason : "Aborted", "AbortError");
}

/** A readable that yields `prefix` first, then the source stream's bytes. */
export function prependBytes(readable: ReadableStream<Uint8Array>, prefix: Uint8Array): ReadableStream<Uint8Array> {
  if (!prefix.byteLength) return readable;
  const reader = readable.getReader();
  let sent = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sent) {
          sent = true;
          controller.enqueue(prefix.slice());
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
