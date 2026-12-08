/**
 * Minimal `cloudflare:workers` shim for running the Worker bundle under plain
 * Node (see local.ts). Only the base class used by src/account-cooldown.ts.
 */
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
