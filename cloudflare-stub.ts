/**
 * Minimal `cloudflare:workers` shim for running the Worker bundle under plain
 * Node (see local.ts).
 */
export function waitUntil(promise: Promise<unknown>): void {
  // Node timers keep running after the response is returned.
  void promise.catch(() => {});
}

export class DurableObject {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(ctx: any, env: any) {
    this.ctx = ctx;
    this.env = env;
  }
}
