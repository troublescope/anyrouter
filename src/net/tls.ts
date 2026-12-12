// Userspace TLS adapter over an established duplex byte transport.
//
// Adapted from Floway's @floway-dev/http userspace TLS adapter (MIT):
// workerd's `Socket.startTls()` cannot wrap a duplex that has already
// exchanged plain bytes (https://github.com/cloudflare/workerd/issues/2712),
// so every post-handshake TLS upgrade on Workers — the inner leg to an
// HTTPS upstream after an HTTP CONNECT / SOCKS5 / trojan handshake — runs
// through this adapter instead. `@reclaimprotocol/tls` provides a TLS
// 1.2/1.3 client in JS over Web Crypto; we wrap it as an adapter that takes
// a duplex byte transport and returns a fresh { readable, writable } pair
// carrying the peer's decrypted application data.
//
// Deliberately narrower than Floway's version: no separate verifyHost /
// certificate-identity callback (that needs Floway's patched fork of the
// library) and no REALITY hooks. SNI and certificate identity are the same
// `host`, which covers domain-named upstreams — the only shape provider
// URLs take.

import { makeTLSClient, setCryptoImplementation } from "@reclaimprotocol/tls";
import { webcryptoCrypto } from "@reclaimprotocol/tls/webcrypto";

import { abortReason, copyBytes, type DuplexStream, type TlsUpgradeOptions } from "./duplex";

let cryptoInstalled = false;
function ensureCrypto(): void {
  if (cryptoInstalled) return;
  setCryptoImplementation(webcryptoCrypto);
  cryptoInstalled = true;
}

export async function userspaceTls(transport: DuplexStream, opts: TlsUpgradeOptions): Promise<DuplexStream> {
  ensureCrypto();
  if (opts.signal?.aborted) throw abortReason(opts.signal);

  const writer = transport.writable.getWriter();
  const reader = transport.readable.getReader();

  let detachAbortListener: (() => void) | null = null;
  const cleanupSignal = (): void => {
    detachAbortListener?.();
    detachAbortListener = null;
  };

  // Two paths can drop the plaintext stream out from under us (the library's
  // double onTlsEnd, and a consumer cancel after the full response). Latch
  // the close so follow-up controller calls after close/error are skipped
  // instead of throwing ERR_INVALID_STATE.
  let plainController!: ReadableStreamDefaultController<Uint8Array>;
  let plainClosed = false;
  let handshakeOk = false;

  let handshakeResolve!: () => void;
  let handshakeReject!: (e: unknown) => void;
  const handshakeDone = new Promise<void>((resolve, reject) => {
    handshakeResolve = resolve;
    handshakeReject = reject;
  });
  handshakeDone.catch(() => { /* passive sink; the await below is the real handler */ });

  const swallow = (promise: Promise<unknown>) => { void promise.catch(() => {}); };

  const closePlain = (error?: unknown): void => {
    if (plainClosed) return;
    plainClosed = true;
    cleanupSignal();
    if (error !== undefined) {
      try { plainController.error(error); } catch { /* already closed/errored */ }
      swallow(writer.abort(error));
    } else {
      try { plainController.close(); } catch { /* already closed/errored */ }
      swallow(writer.close());
    }
  };

  const safeEnqueue = (chunk: Uint8Array): void => {
    if (plainClosed) return;
    try {
      plainController.enqueue(chunk);
    } catch (err) {
      closePlain(err);
    }
  };

  let pendingPrefix: Uint8Array | null = opts.prefix ?? null;

  const tlsOptions: Parameters<typeof makeTLSClient>[0] = {
    host: opts.host,
    verifyServerCertificate: !opts.insecure,
    ...(opts.alpn === undefined ? {} : { applicationLayerProtocols: opts.alpn }),
    // AES-GCM suites route through Web Crypto (hardware-accelerated);
    // ChaCha20-Poly1305 would fall back to pure-JS noble ciphers, roughly
    // 10x slower per byte and dominant on short-lived connections.
    cipherSuites: ["TLS_AES_256_GCM_SHA384", "TLS_AES_128_GCM_SHA256"],
    write({ header, content }: { header: Uint8Array; content: Uint8Array }) {
      const prefixLen = pendingPrefix ? pendingPrefix.byteLength : 0;
      const out = new Uint8Array(prefixLen + header.byteLength + content.byteLength);
      let off = 0;
      if (pendingPrefix) {
        out.set(pendingPrefix, off);
        off += prefixLen;
        pendingPrefix = null;
      }
      out.set(header, off);
      off += header.byteLength;
      out.set(content, off);
      writer.write(out).catch((e: unknown) => {
        if (!handshakeOk) handshakeReject(e);
        else closePlain(e);
      });
    },
    onHandshake() {
      handshakeOk = true;
      handshakeResolve();
    },
    onApplicationData(plaintext: Uint8Array) {
      safeEnqueue(copyBytes(plaintext));
    },
    onTlsEnd(error?: Error) {
      if (!handshakeOk) {
        handshakeReject(error ?? new Error("TLS ended before handshake"));
        return;
      }
      closePlain(error);
    },
  };

  const tlsClient = makeTLSClient(tlsOptions);

  const plainReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      plainController = controller;
    },
    cancel(reason) {
      plainClosed = true;
      cleanupSignal();
      swallow(tlsClient.end());
      swallow(reader.cancel(reason));
      if (reason instanceof Error) swallow(writer.abort(reason));
      else swallow(writer.close());
    },
  });

  const plainWritable = new WritableStream<Uint8Array>({
    async write(chunk) {
      await tlsClient.write(chunk);
    },
    async close() {
      try { await tlsClient.end(); } catch { /* peer may already be gone */ }
      try { await writer.close(); } catch { /* peer may already be gone */ }
    },
    async abort(reason) {
      try { await tlsClient.end(); } catch { /* peer may already be gone */ }
      try { await writer.abort(reason); } catch { /* peer may already be gone */ }
    },
  });

  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          await tlsClient.end().catch(() => {});
          closePlain();
          return;
        }
        await tlsClient.handleReceivedBytes(value);
      }
    } catch (e) {
      if (!handshakeOk) handshakeReject(e);
      else closePlain(e);
    } finally {
      try { reader.releaseLock(); } catch { /* lock already released */ }
    }
  })();

  if (opts.signal) {
    const signal = opts.signal;
    const onAbort = (): void => {
      const reason = abortReason(signal);
      if (!handshakeOk) handshakeReject(reason);
      else closePlain(reason);
      swallow(reader.cancel(reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    detachAbortListener = () => { signal.removeEventListener("abort", onAbort); };
    if (signal.aborted) onAbort();
  }

  try {
    await tlsClient.startHandshake();
    await handshakeDone;
  } catch (err) {
    cleanupSignal();
    swallow(reader.cancel(err));
    try { writer.releaseLock(); } catch { /* lock already released */ }
    throw err;
  }

  return { readable: plainReadable, writable: plainWritable };
}
