import { expect, it } from "vitest";
import { matches, newDots, chart, flow, streamTrails } from "../admin/src/traffic";
import { connectionFlow, other } from "../admin/src/connection-flow";
import { populated } from "../admin/test/fixture";

const event = { requestId: "one", keyId: "k", attempts: [{ accountId: "x", status: 503, latencyMs: 200 }, { accountId: "y", status: 200, latencyMs: 80 }] };
const rows = event.attempts.map((a,i) => ({ bucket: 1, keyId: "k", providerId: a.accountId, count: 1, errors: 1-i, final: i, latency: 280, providerLatency: a.latencyMs }));
const data = { start: 0, size: 2, step: 60, rows:rows.map(row => ({...row,cost:0,priced:0,saved:0})), logs:[], events: [event] };
it("maps both attempts to real lines, suppresses repeats and caps bursts", () => {
  const graph = flow(data.rows);
  const [failed,success] = newDots([event],new Set());
  expect(failed!.duration).toBeGreaterThan(success!.duration);
  expect(failed!.delay+failed!.duration).toBeLessThanOrEqual(success!.delay);
  expect(newDots([event], new Set()).map(d => [d.line,d.failed])).toEqual(graph.lines.map(l => [l.id, !!l.errors]));
  expect(newDots([event], new Set([event.requestId]))).toEqual([]);
  expect(newDots(Array.from({length: 40}, (_,i) => ({ ...event, requestId:String(i) })),new Set())).toHaveLength(20);
});
it("draws open streams without changing totals and drops a trail on completion", () => {
  const stream = {requestId:"one",keyId:"k",providerId:"y",startedAt:10};
  const open = { ...data, rows:[], streams:[stream], events:[] };
  expect(streamTrails(open)).toHaveLength(1);
  expect(connectionFlow(open,130).curves[0]).toMatchObject({count:0,providerId:"y"});
  expect(streamTrails({...data, streams:[stream]})).toEqual([]);
});
it("places chips at curve centers, spaces anchors and removes a crossing", () => {
  const link = (keyId:string,providerId:string,count:number) => ({...data.rows[1]!,keyId,providerId,count});
  const graph = connectionFlow({...data,rows:[link("a","y",100),link("b","x",50),link("a","x",1)]},140);
  expect(graph.providerId.map(n => n.id)).toEqual(["y","x"]);
  const [ay,bx,ax] = graph.curves;
  expect(graph.curves.every(l => l.thickness >= 1.5 && l.thickness <= 3)).toBe(true);
  expect(ay!.chip).toEqual({x:70,y:(ay!.start+ay!.end)/2,visible:true});
  expect(graph.keyId.every(n => n.y>=22 && n.y<=graph.height-22)).toBe(true);
  const dense = connectionFlow({...data, rows:[link("a","y",2),link("a","x",2),link("b","x",2),link("b","y",2)]},100);
  expect(dense.curves.filter(l => !l.chip.visible)).toHaveLength(2);
  expect(ax!.start-ay!.start).toBeGreaterThan((ay!.thickness+ax!.thickness)/2);
  expect(bx!.end-ax!.end).toBeGreaterThan((bx!.thickness+ax!.thickness)/2);
  expect(ay!.path).toMatch(/^M0 .*C.*140 /);
});
it("groups long tails without losing requests or mapping pulses to unrelated lines", () => {
  const rows = Array.from({length:7},(_,i) => ({...data.rows[1]!,keyId:`k${i}`,providerId:`p${i}`,count:i+1}));
  const graph = connectionFlow({...data,rows},120);
  expect(graph.keyId).toHaveLength(5);
  expect(graph.providerId.find(n => n.id === other)?.count).toBe(6);
  expect(graph.curves.find(l => l.id === graph.connections.get(JSON.stringify(["k0","p0"])))?.count).toBe(6);
  expect(graph.keyId.reduce((sum,n) => sum+n.count,0)).toBe(28);
});
it("counts one final outcome and exposes the failed target in filtered logs and buckets", () => {
  expect(chart(data,null,"status").summary).toMatchObject({ count:1, errors:0, latency:280 });
  const filter = { side:"providerId", id:"x" } as const;
  expect(matches({ ...populated.recentLogs[0]!, attempts:event.attempts },filter)).toBe(true);
  expect(chart(data,filter,"keyId").bars[1]).toMatchObject({ count:1, errors:1, latency:200, time:60 });
  expect(chart(data,null,"providerId").groups).toEqual(["y"]);
});
