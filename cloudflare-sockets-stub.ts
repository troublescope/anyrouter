// Local-harness stand-in for `cloudflare:sockets`, sibling of
// cloudflare-stub.ts. The Node harness bundles the real Worker code with
// esbuild aliases; this module backs the proxy/TLS stack's
// `connect()` with node:net / node:tls so proxied egress can be exercised
// locally. Never imported by the Worker build.

import net from "node:net";
import tls from "node:tls";

interface SocketAddressLike { hostname: string; port: number }
interface SocketOptionsLike { secureTransport?: string; allowHalfOpen?: boolean }

function toReadable(socket: net.Socket | tls.TLSSocket): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      socket.on("data", (chunk: Buffer | Uint8Array) => {
        try { controller.enqueue(new Uint8Array(chunk)); } catch { /* already closed */ }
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

function toWritable(socket: net.Socket | tls.TLSSocket): WritableStream<Uint8Array> {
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

export function connect(address: SocketAddressLike, options?: SocketOptionsLike) {
  const secure = options?.secureTransport === "on";
  const socket = secure
    ? tls.connect({ host: address.hostname, port: address.port, servername: address.hostname })
    : net.connect({ host: address.hostname, port: address.port, allowHalfOpen: options?.allowHalfOpen ?? true });
  socket.on("error", () => { /* surfaced via opened/streams */ });
  const opened = new Promise<void>((resolve, reject) => {
    socket.once(secure ? "secureConnect" : "connect", resolve);
    socket.once("error", reject);
  });
  const closed = new Promise<void>((resolve) => { socket.once("close", () => resolve()); });
  return {
    readable: toReadable(socket),
    writable: toWritable(socket),
    opened,
    closed,
    close: async () => { socket.destroy(); },
  };
}
