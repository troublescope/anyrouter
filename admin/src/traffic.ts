import type { TrafficData, UsageLogEntry } from "../../src/admin/contracts";

export type Side = "keyId" | "providerId";
export type Filter = { side: Side; id: string } | null;
export type Split = Side | "status";
export function matches(log: UsageLogEntry, filter: Filter) {
  if (!filter) return true;
  if (filter.side === "keyId") return (log.routerKeyId ?? "") === filter.id;
  return log.attempts?.some(a => a.accountId === filter.id) ?? (log.accountId ?? log.provider ?? "") === filter.id;
}

export const edge = (key: string, provider: string) => JSON.stringify([key, provider]);
export function newDots(events: TrafficData["events"], seen: Set<string>) {
  return events.filter(e => !seen.has(e.requestId)).flatMap((e,index) => {
    let delay = index*.045;
    return e.attempts.map((a,i) => {
      const duration = Math.min(2.6,.65+a.latencyMs/1300);
      const dot = { id:`${e.requestId}:${i}`, line:edge(e.keyId,a.accountId), failed:a.status>=400, duration, delay };
      delay += duration;
      return dot;
    });
  }).slice(0,20);
}

export function streamTrails(data: TrafficData) {
  const closed = new Set(data.events.map(event => event.requestId));
  return (data.streams ?? []).filter(s => !closed.has(s.requestId)).slice(0,20)
    .map(s => ({ ...s, line: edge(s.keyId, s.providerId) }));
}

function stats() { return { count: 0, errors: 0, latency: 0 }; }
function add(target: ReturnType<typeof stats>, row: ReturnType<typeof stats>, latency = row.latency) {
  target.count += row.count;
  target.errors += row.errors;
  target.latency += latency;
}
type Node = ReturnType<typeof stats> & { id: string };
export function flow(rows: TrafficData["rows"]) {
  const nodes = { keyId: new Map<string, Node>(), providerId: new Map<string, Node>() };
  const lines = new Map<string, Node & { keyId: string; providerId: string }>();
  let total = 0;
  for (const row of rows) {
    for (const side of ["keyId", "providerId"] as const) {
      if (side === "providerId" ? !row.providerId : !row.final) continue;
      const id = row[side];
      const node = nodes[side].get(id) ?? { id, ...stats() };
      add(node, row, side === "providerId" ? row.providerLatency : row.latency);
      nodes[side].set(id, node);
    }
    if (!row.providerId) continue;
    total += row.count;
    const id = edge(row.keyId, row.providerId);
    const line = lines.get(id) ?? { id, keyId: row.keyId, providerId: row.providerId, ...stats() };
    add(line, row, row.providerLatency);
    lines.set(id, line);
  }
  const sorted = (map: Map<string, Node>) => [...map.values()].sort((a,b) => b.count - a.count || a.id.localeCompare(b.id));
  return { keyId: sorted(nodes.keyId), providerId: sorted(nodes.providerId), lines: [...lines.values()], total };
}

export function chart(data: TrafficData, filter: Filter, split: Split) {
  const buckets = Array.from({ length: data.size }, (_, i) => ({ ...stats(), time: data.start + data.step * i, parts: new Map<string, number>() }));
  const summary = { ...stats(), cost: 0, priced: 0, saved: 0 };
  const totals = new Map<string, number>();
  for (const row of data.rows) {
    if (filter && filter.id !== row[filter.side]) continue;
    if (!row.final && filter?.side !== "providerId") continue;
    const bucket = buckets[row.bucket]!;
    const latency = filter?.side === "providerId" ? row.providerLatency : row.latency;
    add(summary, row, latency);
    summary.cost += row.cost;
    summary.priced += row.priced;
    summary.saved += row.saved;
    add(bucket, row, latency);
    if (split !== "status") {
      const id = row[split];
      bucket.parts.set(id, (bucket.parts.get(id) ?? 0) + row.count);
      totals.set(id, (totals.get(id) ?? 0) + row.count);
    }
  }
  const groups = [...totals.keys()].sort((a,b) => totals.get(b)! - totals.get(a)!).slice(0,4);
  const bars = buckets.map(bucket => {
    const parts = split === "status" ? [bucket.count - bucket.errors, bucket.errors] : groups.map(id => bucket.parts.get(id) ?? 0);
    if (totals.size > groups.length) parts.push(bucket.count - parts.reduce((a,b) => a+b, 0));
    let offset = 0;
    return { ...bucket, segments: parts.map(value => ({ value, end: offset += value })) };
  });
  return { summary, bars, groups, other: totals.size > groups.length, max: Math.max(1, ...bars.map(b => b.count)) };
}
