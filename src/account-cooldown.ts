import { DurableObject } from "cloudflare:workers";
import type { TrafficStream } from "./admin/contracts";

export const STREAM_OBJECT = "traffic-streams-v1";

// All aliases share the same account/model state and one batched read.
export const ROUTING_OBJECT = "routing-state-v3";
const PROBE_LEASE_MS = 6 * 60_000; // Longer than the upstream stream timeout.
const SAMPLE_INTERVAL_MS = 10_000;
const FAILURE_THRESHOLD = 2;

export type RoutingKey = readonly [accountId: string, model: string];

export type TargetHealth = {
  account_id: string;
  upstream_model: string;
  state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  backoff_level: number;
  open_until: number;
  hard_until: number;
  status: number | null;
  probe_id: string | null;
  probe_until: number;
  ttfb_ms: number | null;
  sampled_at: number;
};

export type ReauthState = { account_id: string; status: number; open_until: number };
export type RoutingOutcome =
  | { kind: "success"; ttfbMs: number }
  | { kind: "transient" | "reauth" | "content" | "missing"; status: number; retryUntil: number }
  | { kind: "neutral" };
export type RoutingAttempt = { startedAt: number; probeId: string | null; outcome: RoutingOutcome };

function closed(key: RoutingKey, previous?: TargetHealth): TargetHealth {
  return {
    account_id: key[0], upstream_model: key[1], state: "closed", consecutive_failures: 0,
    backoff_level: 0, open_until: 0, hard_until: 0, status: null, probe_id: null, probe_until: 0,
    ttfb_ms: previous?.ttfb_ms ?? null, sampled_at: previous?.sampled_at ?? 0,
  };
}

export class AccountCooldown extends DurableObject<Env> {
  // Transient animation hints only. Completed usage is authoritative in D1.
  private streams = new Map<string, TrafficStream>();

  trackStream(requestId: string, stream?: TrafficStream) {
    if (!stream) this.streams.delete(requestId);
    else {
      this.streams.set(requestId, stream);
      if (this.streams.size > 20) this.streams.delete(this.streams.keys().next().value!);
    }
  }

  openStreams() {
    const cutoff = Date.now() - 300_000;
    for (const [id, stream] of this.streams) if (stream.startedAt < cutoff) this.streams.delete(id);
    return [...this.streams.values()];
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The deployed namespace is already SQLite-backed. These tables live in the routing coordinator.
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS routing_targets (
      account_id TEXT NOT NULL, upstream_model TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('closed', 'open', 'half_open')),
      consecutive_failures INTEGER NOT NULL, backoff_level INTEGER NOT NULL,
      open_until INTEGER NOT NULL, hard_until INTEGER NOT NULL, status INTEGER,
      probe_id TEXT, probe_until INTEGER NOT NULL, ttfb_ms REAL, sampled_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, upstream_model)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS routing_reauth (
      account_id TEXT PRIMARY KEY, status INTEGER NOT NULL, open_until INTEGER NOT NULL
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS routing_turns (combo_id TEXT PRIMARY KEY, turn INTEGER NOT NULL)");
  }

  snapshot(keys: RoutingKey[], roundRobinCombo?: string) {
    const sql = this.ctx.storage.sql;
    const targets = sql.exec<TargetHealth>(`SELECT t.* FROM json_each(?) k JOIN routing_targets t
      ON t.account_id = json_extract(k.value, '$[0]') AND t.upstream_model = json_extract(k.value, '$[1]')`,
    JSON.stringify(keys)).toArray();
    const accounts = sql.exec<ReauthState>(`SELECT * FROM routing_reauth WHERE account_id IN
      (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(keys.map(([account]) => account))])).toArray();
    return { targets, accounts, turn: roundRobinCombo === undefined ? 0 : this.nextTurn(roundRobinCombo) };
  }

  nextTurn(combo: string): number {
    return this.ctx.storage.sql.exec<{ turn: number }>(`INSERT INTO routing_turns (combo_id, turn) VALUES (?, 0)
      ON CONFLICT (combo_id) DO UPDATE SET turn = (turn + 1) % 2147483648 RETURNING turn`, combo).toArray()[0]!.turn;
  }

  private target(key: RoutingKey): TargetHealth | undefined {
    return this.ctx.storage.sql.exec<TargetHealth>("SELECT * FROM routing_targets WHERE account_id = ? AND upstream_model = ?", ...key).toArray()[0];
  }

  private reauth(accountId: string): ReauthState | null {
    return this.ctx.storage.sql.exec<ReauthState>("SELECT * FROM routing_reauth WHERE account_id = ?", accountId).toArray()[0] ?? null;
  }

  private save(row: TargetHealth): TargetHealth {
    this.ctx.storage.sql.exec(`INSERT INTO routing_targets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id, upstream_model) DO UPDATE SET
        state = excluded.state, consecutive_failures = excluded.consecutive_failures, backoff_level = excluded.backoff_level,
        open_until = excluded.open_until, hard_until = excluded.hard_until, status = excluded.status,
        probe_id = excluded.probe_id, probe_until = excluded.probe_until, ttfb_ms = excluded.ttfb_ms, sampled_at = excluded.sampled_at`,
    row.account_id, row.upstream_model, row.state, row.consecutive_failures, row.backoff_level, row.open_until,
    row.hard_until, row.status, row.probe_id, row.probe_until, row.ttfb_ms, row.sampled_at);
    return row;
  }

  // Synchronous SQLite read/modify/write: no other RPC can claim between the check and transition.
  claimProbe(key: RoutingKey, requestId: string, early: boolean) {
    const now = Date.now();
    const account = this.reauth(key[0]);
    let target = this.target(key) ?? null;
    if (account && account.open_until > now) return { admitted: false, probe: false, target, account };
    if (!target || target.state === "closed") return { admitted: true, probe: false, target, account };
    const claimable = target.state === "open"
      ? target.open_until <= now || (early && target.hard_until <= now)
      : target.probe_until <= now;
    if (claimable) target = this.save({ ...target, state: "half_open", probe_id: requestId, probe_until: now + PROBE_LEASE_MS });
    return { admitted: claimable, probe: claimable, target, account };
  }

  recordOutcome(key: RoutingKey, { startedAt, probeId, outcome }: RoutingAttempt): {
    target?: TargetHealth;
    account?: ReauthState | null;
  } {
    const now = Date.now();
    const row = this.target(key) ?? closed(key);
    if (probeId !== null && row.probe_id !== probeId) return {}; // Superseded lease or admin reset.
    if (outcome.kind === "reauth") {
      const account = { account_id: key[0], status: outcome.status, open_until: now + 30 * 60_000 };
      this.ctx.storage.sql.exec(`INSERT INTO routing_reauth VALUES (?, ?, ?)
        ON CONFLICT (account_id) DO UPDATE SET status = excluded.status, open_until = excluded.open_until`,
      account.account_id, account.status, account.open_until);
      return { account, ...(probeId ? { target: this.save({ ...row, state: "open", probe_id: null, probe_until: 0 }) } : {}) };
    }
    if (probeId === null && row.state !== "closed") {
      // Parallel in-flight failures may extend Retry-After, but cannot reset a breaker or steal its probe.
      if (row.state === "open" && outcome.kind === "transient" && outcome.retryUntil > Math.max(now, row.hard_until)) {
        return { target: this.save({ ...row, hard_until: outcome.retryUntil, open_until: Math.max(row.open_until, outcome.retryUntil) }) };
      }
      return {};
    }
    if (outcome.kind === "success") {
      const next = closed(key, row);
      const account = this.reauth(key[0]);
      const clearedAuth = account !== null && startedAt >= account.open_until;
      if (clearedAuth) this.ctx.storage.sql.exec("DELETE FROM routing_reauth WHERE account_id = ?", key[0]);
      const sample = row.ttfb_ms === null || now - row.sampled_at >= SAMPLE_INTERVAL_MS;
      if (sample) {
        const ms = Math.max(1, outcome.ttfbMs);
        next.ttfb_ms = row.ttfb_ms === null ? ms : 0.7 * row.ttfb_ms + 0.3 * ms;
        next.sampled_at = now;
      }
      return {
        ...(clearedAuth ? { account: null } : {}),
        ...(sample || row.state !== "closed" || row.consecutive_failures > 0 ? { target: this.save(next) } : {}),
      };
    }
    if (outcome.kind === "neutral") {
      return probeId ? { target: this.save({ ...row, state: "open", probe_id: null, probe_until: 0 }) } : {};
    }
    if (outcome.kind === "content" || outcome.kind === "missing") {
      const until = now + (outcome.kind === "content" ? 12_000 : 600_000);
      return { target: this.save({ ...closed(key, row), state: "open", status: outcome.status, open_until: until, hard_until: until }) };
    }
    const count = row.consecutive_failures + 1;
    const open = count >= FAILURE_THRESHOLD || probeId !== null || outcome.status === 429 || outcome.retryUntil > now;
    const level = Math.min(6, row.backoff_level + (probeId === null ? 0 : 1));
    const delay = Math.round(Math.min(600_000, 10_000 * 2 ** level * (1 + Math.random() * 0.2)));
    return { target: this.save({
      ...row, state: open ? "open" : "closed", status: outcome.status,
      consecutive_failures: count, backoff_level: level, probe_id: null, probe_until: 0,
      open_until: open ? Math.max(now + delay, outcome.retryUntil) : 0, hard_until: outcome.retryUntil,
    }) };
  }

  describeAccounts(accountIds: string[]) {
    return this.ctx.storage.sql.exec<ReauthState & { needsReauth: number }>(`WITH selected AS (SELECT value FROM json_each(?)), reasons AS (
      SELECT account_id, status, open_until, 1 AS needsReauth FROM routing_reauth WHERE account_id IN selected
      UNION ALL
      SELECT account_id, status, open_until, 0 FROM routing_targets
      WHERE account_id IN selected AND state != 'closed' AND open_until > ?
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY needsReauth DESC, open_until DESC) AS rank FROM reasons
    ) SELECT account_id, status, open_until, needsReauth FROM ranked WHERE rank = 1`, JSON.stringify(accountIds), Date.now()).toArray();
  }

  clearAccount(accountId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM routing_targets WHERE account_id = ?", accountId);
    this.ctx.storage.sql.exec("DELETE FROM routing_reauth WHERE account_id = ?", accountId);
  }
}
