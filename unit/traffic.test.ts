import { expect, it, vi } from "vitest";
import { matches, newDots, chart, flow, streamTrails, rejections } from "../admin/src/traffic";
import { bezier, connectionFlow, other, pillHeight, snap } from "../admin/src/connection-flow";
import { populated } from "../admin/test/fixture";
import { terminalId } from '../src/usage';
import { unavailable, rejected } from '../src/admin/contracts';

const event = { requestId: "one", keyId: "k", attempts: [{ accountId: "x", status: 503, latencyMs: 200 }, { accountId: "y", status: 200, latencyMs: 80 }] };
const rows = event.attempts.map((a,i) => ({ bucket: 1, keyId: "k", providerId: a.accountId, count: 1, errors: 1-i, final: i, latency: 280, providerLatency: a.latencyMs }));
const data = { start: 0, size: 2, step: 60, rows:rows.map(row => ({...row,cost:0,priced:0,saved:0})), logs:[], events: [event] };
it('classifies failures by origin, including both meanings of 429',()=>{
  for (const errorCode of ['invalid_api_key','invalid_request','rate_limit_exceeded','no_provider']) {
    expect(terminalId({httpStatus:429,errorCode,provider:null,attempts:[]})).toBe(errorCode==='no_provider'?unavailable:rejected);
  }
  for (const [status,errorCode] of [[429,'rate_limit_exceeded'],[504,'upstream_timeout'],[502,'upstream_unavailable']] as const) {
    expect(terminalId({httpStatus:status,errorCode,provider:null,attempts:[{accountId:'x',status,latencyMs:1}]})).toBeUndefined();
  }
});
it('counts routing failures once overall and never against the intended account',()=>{
  const failed = {...data,rows:[...data.rows,{...data.rows[1]!,providerId:unavailable,errors:1,target:'y'}]};
  expect(chart(failed,null,'status').summary).toMatchObject({count:2,errors:1,routerErrors:1});
  expect(chart(failed,{side:'providerId',id:'y'},'status').summary).toMatchObject({count:1,errors:0,routerErrors:0});
  const graph = connectionFlow(failed,390);
  expect(newDots([{...event,attempts:[],terminalId:unavailable}],new Set())).toEqual([]);
  expect(graph.curves.map(l=>l.providerId)).toEqual(['x','y']);
});
it('groups rejections across buckets by reason and source and filters a single reason',()=>{
  const rows=['invalid_api_key','rate_limit_exceeded','invalid_request','invalid_api_key'].map((code,i)=>({
    ...data.rows[1]!,providerId:rejected,errors:1,code,keyId:i===3?'k2':'k',latest:i+10,bucket:i%2,
  }));
  const report=rejections({...data,rows});
  expect(report.groups.map(g=>g.count)).toEqual([2,1,1]);
  expect(report.groups[0]).toMatchObject({sources:new Set(['k','k2']),latest:13});
  expect(report.sources.get('k')).toBe(3);
  expect(chart({...data,rows},{side:'providerId',id:rejected,code:'invalid_api_key'},'status').summary.count).toBe(2);
});
it("maps attempts to real lines, deduplicates and spreads complete batches over four seconds", () => {
  const graph = flow(data.rows);
  const [failed,success] = newDots([event],new Set());
  expect(failed!.duration).toBeGreaterThan(success!.duration);
  expect(failed!.delay+failed!.duration).toBeLessThanOrEqual(success!.delay);
  expect(newDots([event], new Set()).map(d => [d.line,d.failed])).toEqual(graph.lines.map(l => [l.id, !!l.errors]));
  expect(newDots([event], new Set([event.requestId]))).toEqual([]);
  const seen = new Set<string>();
  const batch = Array.from({length: 40}, (_,i) => ({ ...event, requestId:String(i) }));
  const dots = newDots([...batch,...batch],seen);
  expect(dots).toHaveLength(80);
  expect(dots.at(-2)?.delay).toBe(4000);
  expect(newDots(batch,seen)).toEqual([]);
  const log = populated.recentLogs[0]!;
  expect(newDots([{requestId:log.requestId,keyId:'k',attempts:[]}],seen,[log])).toEqual([]);
  expect(newDots([{requestId:log.requestId,keyId:'k',attempts:[]}],new Set(),[log])[0]).toMatchObject({providerId:'North',failed:false});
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
  expect(ay!.chip).toEqual({x:(ay!.a.x+ay!.b.x)/2,y:(ay!.start+ay!.end)/2,visible:true});
  expect(graph.keyId.every(n => n.y>=0 && n.y<=graph.height-pillHeight)).toBe(true);
  const dense = connectionFlow({...data, rows:[link("a","y",2),link("a","x",2),link("b","x",2),link("b","y",2)]},100);
  expect(dense.curves.filter(l => !l.chip.visible)).toHaveLength(2);
  expect(ax!.start-ay!.start).toBeGreaterThan((ay!.thickness+ax!.thickness)/2);
  expect(bx!.end-ax!.end).toBeGreaterThan((bx!.thickness+ax!.thickness)/2);
});
it('snaps, clamps and keeps both ends and chips attached during movement',()=>{
  expect(snap({x:13,y:-5},40,40)).toEqual({x:16,y:0});
  expect(snap({x:82,y:100},43,44)).toEqual({x:40,y:40});
  for (let i=-80;i<580;i+=8) {
    const graph=connectionFlow(data,480,null,{'keyId:k':{x:i,y:i},'providerId:y':{x:450-i,y:i/2}});
    for (const line of graph.curves) {
      const from=graph.keyId[0]!,to=graph.providerId.find(n=>n.id===line.providerId)!;
      expect(line.a.x).toBe(from.x+from.w);
      expect(line.b.x).toBe(to.x);
      expect(Math.abs(line.a.y-from.y-pillHeight/2)).toBeLessThan(12);
      expect(line.b.y).toBe(to.y+pillHeight/2);
      expect(line.sample(0)).toEqual(line.a);
      expect(line.sample(1)).toEqual(line.b);
      expect(line.sample(.5).x).toBeCloseTo(line.chip.x);
      expect(line.sample(.5).y).toBeCloseTo(line.chip.y);
    }
  }
  expect(bezier({x:0,y:3},{x:100,y:3}).sample(.25).x).toBeCloseTo(25,1);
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

it.each(["1h", "24h", "7d"] as const)("ignores malformed buckets without losing valid summary rows (%s)", range => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const size = range === "1h" ? 30 : range === "24h" ? 48 : 168;
  const valid = { ...data.rows[0]!, final: 1, bucket: size - 1, count: 4 };
  const invalid = [1.5, -1, size].map(bucket => ({ ...valid, bucket, count: 100 }));
  try {
    const result = chart({ ...data, size, rows: [valid, ...invalid] }, null, "status");
    expect(result.summary.count).toBe(4);
    expect(result.bars.at(-1)?.count).toBe(4);
    expect(warn).toHaveBeenCalledWith("Dropped 3 traffic row(s) with invalid bucket indexes");
  } finally { warn.mockRestore(); }
});
