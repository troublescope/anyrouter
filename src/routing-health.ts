import { ROUTING_OBJECT, type ReauthState, type RoutingAttempt, type RoutingKey, type TargetHealth } from "./account-cooldown";

const SNAPSHOT_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 512;
type Cached<T> = { value: T | null; at: number };
type Cache = { targets: Map<string, Cached<TargetHealth>>; accounts: Map<string, Cached<ReauthState>> };
const caches = new WeakMap<Env["ACCOUNT_COOLDOWN"], Cache>();

export function routingKeyId(key: RoutingKey): string {
  return JSON.stringify(key);
}

export function invalidateRoutingHealth(env: Env): void {
  caches.delete(env.ACCOUNT_COOLDOWN);
}

function save<T>(cache: Map<string, Cached<T>>, key: string, value: T | null, at: number) {
  const previous = cache.get(key);
  if (previous && previous.at > at) return;
  if (!previous && cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, { value, at });
}

export function routingHealth(env: Env, waitUntil?: (promise: Promise<unknown>) => void) {
  const namespace = env.ACCOUNT_COOLDOWN;
  let existing = caches.get(namespace);
  if (!existing) {
    existing = { targets: new Map(), accounts: new Map() };
    caches.set(namespace, existing);
  }
  const cache = existing;
  const stub = () => namespace.getByName(ROUTING_OBJECT);
  const warn = (message: string) => console.warn(JSON.stringify({ message }));

  return {
    async snapshot(keys: RoutingKey[], roundRobinCombo?: string) {
      const at = Date.now();
      const ids = keys.map(routingKeyId);
      const accounts = [...new Set(keys.map(([account]) => account))];
      const fresh = (entry?: Cached<unknown>) => entry !== undefined && at >= entry.at && at - entry.at < SNAPSHOT_TTL_MS;
      let turn = 0;
      try {
        if (ids.some((id) => !fresh(cache.targets.get(id))) || accounts.some((id) => !fresh(cache.accounts.get(id)))) {
          const task = Promise.resolve(stub().snapshot(keys, roundRobinCombo));
          if (roundRobinCombo !== undefined) waitUntil?.(task.catch(() => undefined));
          const snapshot = await task;
          turn = snapshot.turn;
          const targetsByKey = new Map(snapshot.targets.map((row) => [routingKeyId([row.account_id, row.upstream_model]), row]));
          const accountsById = new Map(snapshot.accounts.map((row) => [row.account_id, row]));
          for (const id of ids) save(cache.targets, id, targetsByKey.get(id) ?? null, at);
          for (const id of accounts) save(cache.accounts, id, accountsById.get(id) ?? null, at);
          // Use the returned snapshot as a fallback if this batch alone exceeds the isolate cache cap.
          const value = <T>(entry: Cached<T> | undefined, fallback: T | undefined) => entry ? entry.value ?? undefined : fallback;
          return {
            turn,
            targets: new Map(ids.map((id) => [id, value(cache.targets.get(id), targetsByKey.get(id))])),
            accounts: new Map(accounts.map((id) => [id, value(cache.accounts.get(id), accountsById.get(id))])),
          };
        }
        if (roundRobinCombo !== undefined) {
          // This RPC advances the counter; it does not fetch another snapshot.
          // If the write fails, keep using the still-valid health snapshot.
          try {
            const task = Promise.resolve(stub().nextTurn(roundRobinCombo));
            waitUntil?.(task.catch(() => undefined));
            turn = await task;
          } catch {
            warn("routing_round_robin_unavailable");
          }
        }
        return {
          turn,
          targets: new Map(ids.map((id) => [id, cache.targets.get(id)?.value ?? undefined])),
          accounts: new Map(accounts.map((id) => [id, cache.accounts.get(id)?.value ?? undefined])),
        };
      } catch {
        warn("routing_snapshot_unavailable");
        // Do not turn a state-store outage into a chat outage or cache the failed read.
        return { turn, targets: new Map<string, TargetHealth | undefined>(), accounts: new Map<string, ReauthState | undefined>() };
      }
    },
    async claim(key: RoutingKey, requestId: string, early: boolean) {
      const at = Date.now();
      try {
        const claim = await stub().claimProbe(key, requestId, early);
        save(cache.targets, routingKeyId(key), claim.target, at);
        save(cache.accounts, key[0], claim.account, at);
        return claim;
      } catch {
        warn("routing_probe_claim_failed");
        return null; // Do not allow concurrent probes when the authoritative claim is uncertain.
      }
    },
    report(key: RoutingKey, attempt: RoutingAttempt) {
      const at = Date.now();
      const task = (async () => {
        const change = await stub().recordOutcome(key, attempt);
        if (change.target !== undefined) save(cache.targets, routingKeyId(key), change.target, at);
        if (change.account !== undefined) save(cache.accounts, key[0], change.account, at);
      })().catch(() => warn("routing_outcome_write_failed"));
      if (waitUntil) waitUntil(task);
      else void task;
    },
  };
}
