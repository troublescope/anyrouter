import type { TrafficData } from "../../src/admin/contracts";
import { terminal } from '../../src/admin/contracts';
import { edge, flow, streamTrails, type Filter, type Side } from "./traffic";

export const other = "\0other";

export type Point = { x:number; y:number };
export type Positions = Record<string,Point>;
export const pillHeight = 72;
export function snap(point:Point, width:number, height:number):Point {
  const grid = (n:number,max:number) => Math.max(0,Math.min(Math.floor(max/8),Math.round(n/8)))*8;
  return {x:grid(point.x,width), y:grid(point.y,height)};
}

// Horizontal tangents with symmetric controls keep the half-length point centered.
export function bezier(a:Point,b:Point) {
  const x = (a.x+b.x)/2;
  return {a,b,sample:arcSampler(a,b),path:`M${a.x} ${a.y} C${x} ${a.y} ${x} ${b.y} ${b.x} ${b.y}`,
    midpoint:{x,y:(a.y+b.y)/2}};
}
function arcSampler(a:Point,b:Point) {
  // Invert cumulative length, rather than advancing t (which slows at the center).
  const point = (t:number) => ({ x:a.x+(b.x-a.x)*t*(1.5-1.5*t+t*t), y:a.y+(b.y-a.y)*t*t*(3-2*t) });
  const samples = Array.from({length:25},(_,i) => point(i/24));
  let length = 0;
  const distances = samples.map((p,i) => {
    if (i) length += Math.hypot(p.x-samples[i-1]!.x,p.y-samples[i-1]!.y);
    return length;
  });
  return (fraction:number) => {
    const target = Math.min(1,Math.max(0,fraction))*length;
    const end = distances.findIndex(d => d>=target);
    if (end<=0) return a;
    const start = distances[end-1]!;
    return point((end-1+(target-start)/(distances[end]!-start))/24);
  };
}

export function connectionFlow(data: TrafficData, width: number, filter: Filter = null, custom:Positions = {},
  pending: {keyId:string;providerId:string}[] = []) {
  // Open streams establish real connections without incrementing completed totals.
  const rows = [...data.rows, ...[...streamTrails(data),...pending].map(s => ({
    keyId:s.keyId, providerId:s.providerId, count:0, errors:0, latency:0, providerLatency:0,
    final:1, bucket:0, cost:0, priced:0, saved:0,
  }))].filter(row=>row.providerId && !terminal(row.providerId));
  const full = flow(rows);
  function top(side: Side) {
    const ids = full[side].filter(n=>custom[side+':'+n.id]).map(n=>n.id);
    if (filter?.side === side && !filter.code && !ids.includes(filter.id)) ids.push(filter.id);
    for (const n of full[side]) if (ids.length<4 && !ids.includes(n.id)) ids.push(n.id);
    return new Set(ids);
  }
  const keys = top("keyId"), providers = top("providerId");
  const key = (id: string) => keys.has(id) ? id : other;
  const provider = (id: string) => providers.has(id) ? id : other;
  const graph = flow(rows.map(r => ({ ...r, keyId:key(r.keyId), providerId:provider(r.providerId) })));
  const connections = new Map(full.lines.map(l => [l.id, edge(key(l.keyId),provider(l.providerId))]));
  const hidden = { keyId:full.keyId.filter(n => !keys.has(n.id)), providerId:full.providerId.filter(n => !providers.has(n.id)) };
  const height = Math.max(208, (pillHeight+16)*Math.max(graph.keyId.length,graph.providerId.length));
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
    const w = Math.min(left ? 176 : 248,Math.round(width*(left ? .34 : .43)/8)*8);
    return graph[side].map((node,i) => {
      const links = lines.filter(l => l[side] === node.id).sort((a,b) => rank(opposite,a[opposite])-rank(opposite,b[opposite]));
      const key = side+':'+node.id;
      const auto = snap({x:left ? 0 : width-w,y:(i+.5)*step-pillHeight/2},width-w,height-pillHeight);
      const pos = custom[key] ? snap(custom[key],width-w,height-pillHeight) : auto;
      const y = pos.y+pillHeight/2;
      const spacing = Math.min(12,20/Math.max(1,links.length-1));
      links.forEach((l,j) => l[left ? "start" : "end"] = y + (j-(links.length-1)/2)*spacing);
      return { ...node, key, ...pos, w };
    });
  }
  const keyId = positions("keyId"), providerId = positions("providerId");
  const curves = lines.map(l => {
    const from = keyId[rank('keyId',l.keyId)]!, to = providerId[rank('providerId',l.providerId)]!;
    const curve = bezier({x:from.x+from.w,y:l.start},{x:to.x,y:l.end});
    return { ...l, ...curve, thickness:1.5+1.5*l.share, chip:{...curve.midpoint,visible:true} };
  });
  for (const l of curves) l.chip.visible = !curves.some(r => r!==l && Math.abs(r.chip.y-l.chip.y)<23 && Math.abs(r.chip.x-l.chip.x)<44);
  return { keyId,providerId,curves,height,hidden,connections,full };
}
