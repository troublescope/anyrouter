// Cloudflare Workers SocketDial: raw TCP via `cloudflare:sockets`, with
// every post-plaintext TLS upgrade running through the userspace adapter
// (workerd's native startTls cannot wrap a socket that already exchanged
// bytes). Only a connect opened directly for TLS (`secureTransport: "on"`)
// is left to workerd.

import { connect } from "cloudflare:sockets";

import { abortReason, normalizeDialHost, type SocketDial } from "./duplex";
import { userspaceTls } from "./tls";

export const cloudflareSocketDial: SocketDial = {
  async connect(host, port, opts) {
    if (opts?.signal?.aborted) throw abortReason(opts.signal);
    const socket = connect(
      { hostname: normalizeDialHost(host), port },
      { allowHalfOpen: !opts?.tls, secureTransport: opts?.tls ? "on" : "off" },
    );
    let removeAbortListener: (() => void) | null = null;
    const abort = (): void => { void socket.close().catch(() => {}); };
    if (opts?.signal) {
      opts.signal.addEventListener("abort", abort, { once: true });
      removeAbortListener = () => { opts.signal?.removeEventListener("abort", abort); };
    }
    // Observe rejection so a failed connect never surfaces as unhandled.
    void socket.closed.catch(() => {}).finally(() => { removeAbortListener?.(); });
    try {
      await socket.opened;
    } catch (cause) {
      removeAbortListener?.();
      await socket.close().catch(() => {});
      if (opts?.signal?.aborted) throw abortReason(opts.signal);
      throw cause;
    }
    if (opts?.signal?.aborted) {
      removeAbortListener?.();
      await socket.close().catch(() => {});
      throw abortReason(opts.signal);
    }
    return {
      readable: socket.readable,
      writable: socket.writable,
      close: async () => {
        removeAbortListener?.();
        await socket.close().catch(() => {});
      },
    };
  },
  startTls: userspaceTls,
};
