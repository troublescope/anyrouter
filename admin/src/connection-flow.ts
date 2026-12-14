import type { TrafficData } from "../../src/admin/contracts";
import { edge, flow, streamTrails, type Filter, type Side } from "./traffic";

export const other = "\0other";

export function connectionFlow(data: TrafficData, width: number, filter: Filter = null) {
  // Open streams establish real connections without incrementing completed totals.
  const rows = [...data.rows, ...streamTrails(data).map(s => ({
    keyId:s.keyId, providerId:s.providerId, count:0, errors:0, latency:0, providerLatency:0,
    final:1, bucket:0, cost:0, priced:0, saved:0,
  }))];
  const full = flow(rows);
  function top(side: Side) {
    const ids = full[side].slice(0,4).map(n => n.id);
    if (filter?.side === side && !ids.includes(filter.id)) ids[3] = filter.id;
    return new Set(ids);
  }
  const keys = top("keyId"), providers = top("providerId");
  const key = (id: string) => keys.has(id) ? id : other;
  const provider = (id: string) => !id || providers.has(id) ? id : other;
  const graph = flow(rows.map(r => ({ ...r, keyId:key(r.keyId), providerId:provider(r.providerId) })));
  const connections = new Map(full.lines.map(l => [l.id, edge(key(l.keyId),provider(l.providerId))]));
  const hidden = { keyId:full.keyId.filter(n => !keys.has(n.id)), providerId:full.providerId.filter(n => !providers.has(n.id)) };
  const height = Math.max(180, 52*Math.max(graph.keyId.length,graph.providerId.length));
  const lines = graph.lines.map(l => ({...l, share:l.count/Math.max(1,graph.total), start:0, end:0}));
  // Alternate weighted neighbor ordering, keeping the lowest crossing count.
  const rank = (side: Side, id: string) => graph[side].findIndex(n => n.id === id);
  function crossings() {
    let score = 0;
    for (const a of lines) for (const b of lines) {
      if (rank("keyId",a.keyId) < rank("keyId",b.keyId) && rank("providerId",a.providerId) > rank("providerId",b.providerId)) score++;
    }
    return score;
  }
  for (const side of ["providerId","keyId","providerId"] as const) {
    const opposite = side === "keyId" ? "providerId" : "keyId";
    const center = (id: string) => {
      let sum = 0, weight = 0;
      for (const l of lines) if (l[side] === id) {
        sum += rank(opposite,l[opposite])*(l.count || 1);
        weight += l.count || 1;
      }
      return weight ? sum/weight : Infinity;
    };
    const before = crossings(), original = [...graph[side]];
    graph[side].sort((a,b) => center(a.id)-center(b.id));
    if (crossings() > before) graph[side] = original;
  }
  function positions(side: Side) {
    const left = side === "keyId", opposite = left ? "providerId" : "keyId";
    const step = height/graph[side].length;
    return graph[side].map((node,i) => {
      const links = lines.filter(l => l[side] === node.id).sort((a,b) => rank(opposite,a[opposite])-rank(opposite,b[opposite]));
      const y = (i+.5)*step + (left ? -1 : 1)*Math.min(15,(step-52)/2);
      const spacing = Math.min(12,20/Math.max(1,links.length-1));
      links.forEach((l,j) => l[left ? "start" : "end"] = y + (j-(links.length-1)/2)*spacing);
      return { ...node, y };
    });
  }
  const keyId = positions("keyId"), providerId = positions("providerId");
  const curves = lines.map(l => {
    const path = `M0 ${l.start} C${width*.5} ${l.start} ${width*.5} ${l.end} ${width} ${l.end}`;
    const y = (l.start+l.end)/2;
    const visible = !lines.some(r => r !== l && Math.abs((r.start+r.end)/2-y)<23);
    return { ...l, path, thickness:1.5+1.5*l.share, chip:{x:width/2,y,visible} };
  });
  return { keyId,providerId,curves,height,hidden,connections,full };
}
