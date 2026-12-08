import { DurableObject } from "cloudflare:workers";

export type Cooldown = { until_ms: number; status: number };

export class AccountCooldown extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Initialization is synchronous: there is no I/O await between setup and the first RPC.
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cooldown (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      until_ms INTEGER NOT NULL,
      status INTEGER NOT NULL
    )`);
  }

  getCooldown(): Cooldown | null {
    return this.ctx.storage.sql.exec<Cooldown>(
      "SELECT until_ms, status FROM cooldown WHERE id = 1 AND until_ms > ?", Date.now(),
    ).toArray()[0] ?? null;
  }

  extendCooldown(untilMs: number, status: number): void {
    this.ctx.storage.sql.exec(`INSERT INTO cooldown (id, until_ms, status) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET until_ms = excluded.until_ms, status = excluded.status
      WHERE excluded.until_ms > cooldown.until_ms`, untilMs, status);
  }

  clearCooldown(): void {
    this.ctx.storage.sql.exec("DELETE FROM cooldown WHERE id = 1");
  }
}
