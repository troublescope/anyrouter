// Node SocketDial for the local harness and tests: raw TCP via node:net,
// TLS upgrades via node:tls (which can wrap an already-open socket, unlike
// workerd). Never imported by the Worker entrypoint.

import net from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";

import {
  abortReason,
  normalizeDialHost,
  type DialedSocket,
  type DuplexStream,
  type SocketDial,
} from "./duplex";

function socketToReadable(socket: Duplex): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      socket.on("data", (chunk: Buffer | Uint8Array) => {
        try { controller.enqueue(new Uint8Array(chunk)); } catch { /* stream already closed */ }
      });
      socket.on("end", () => { try { controller.close(); } catch { /* already closed */ } });
      socket.on("error", (error) => { try { controller.error(error); } catch { /* already closed */ } });
      socket.resume();
    },
    cancel() {
      socket.destroy();
    },
  });
}

function socketToWritable(socket: Duplex): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        socket.write(chunk, (error) => error ? reject(error) : resolve());
      });
    },
    close() {
      socket.end();
    },
    abort() {
      socket.destroy();
    },
  });
}

function dialed(socket: Duplex): DialedSocket {
  // A post-connect socket error with no listener crashes the process;
  // the streams above carry the failure to the consumer instead.
  socket.on("error", () => {});
  return {
    readable: socketToReadable(socket),
    writable: socketToWritable(socket),
    close: async () => { socket.destroy(); },
  };
}

export const nodeSocketDial: SocketDial = {
  async connect(host, port, opts) {
    if (opts?.signal?.aborted) throw abortReason(opts.signal);
    const dialHost = normalizeDialHost(host);
    const signal = opts?.signal;
    // tls.connect honours `signal` at runtime but ConnectionOptions in
    // @types/node has not caught up; the suppression fails loudly when the
    // types land the option, at which point it can be dropped.
    const socket = opts?.tls
      // @ts-expect-error signal is supported at runtime
      ? tls.connect({ host: dialHost, port, servername: dialHost, signal })
      : net.connect({ host: dialHost, port, allowHalfOpen: true, signal });
    await new Promise<void>((resolve, reject) => {
      const ready = opts?.tls ? "secureConnect" : "connect";
      const onReady = (): void => { socket.off("error", onError); resolve(); };
      const onError = (error: Error): void => { socket.off(ready, onReady); reject(error); };
      socket.once(ready, onReady);
      socket.once("error", onError);
    });
    return dialed(socket);
  },

  async startTls(transport: DuplexStream, opts) {
    if (opts.signal?.aborted) throw abortReason(opts.signal);
    const servername = normalizeDialHost(opts.host);
    const duplex = Duplex.fromWeb({
      readable: transport.readable,
      writable: transport.writable,
    } as unknown as Parameters<typeof Duplex.fromWeb>[0]);
    duplex.on("error", () => { /* reported by the TLS socket or the consumer */ });
    if (opts.prefix?.byteLength) {
      await new Promise<void>((resolve, reject) => {
        duplex.write(opts.prefix, (error) => error ? reject(error) : resolve());
      });
    }
    // @ts-expect-error signal is supported at runtime
    const socket = tls.connect({
      socket: duplex,
      host: servername,
      ...(net.isIP(servername) === 0 ? { servername } : {}),
      ALPNProtocols: opts.alpn,
      rejectUnauthorized: !opts.insecure,
      signal: opts.signal,
    });
    await new Promise<void>((resolve, reject) => {
      const onReady = (): void => { socket.off("error", onError); resolve(); };
      const onError = (error: Error): void => { socket.off("secureConnect", onReady); reject(error); };
      socket.once("secureConnect", onReady);
      socket.once("error", onError);
    });
    const result = dialed(socket);
    return { readable: result.readable, writable: result.writable };
  },
};
