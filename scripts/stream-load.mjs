import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalContext, TEST_TOKEN } from '../local.ts';

const mode = process.argv[2];
const ctx = createLocalContext();
await ctx.seed();
ctx.sqlite.exec(`UPDATE provider_accounts SET provider='openai'; UPDATE model_routes SET priority=1 WHERE model_id='combo'`);
ctx.env.RATE_LIMIT_RPM = '10000';
const deltas = mode === 'tie' ? 16 : 256;
const body = JSON.stringify({ model: mode === 'tie' ? 'combo' : 'openai-only', stream: true,
  messages: [{ role: 'user', content: 'abc '.repeat(230000) }] });
const headers = { authorization: `Bearer ${TEST_TOKEN}`, 'content-length': String(body.length), 'content-type': 'application/json' };
const encoder = new TextEncoder();
function frame(stop) {
  const json = JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [{ index: 0, delta: stop ? {} : { content: 'a' }, finish_reason: stop ? 'stop' : null }] });
  return encoder.encode(`data: ${json}\n\n${stop ? 'data: [DONE]\n\n' : ''}`);
}
const delta = frame(false), end = frame(true);
let sends = 0;
function upstream() {
  let sent = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (sent % 64 === 0) await delay(2);
      if (sent++ < deltas) controller.enqueue(delta);
      else { controller.enqueue(end); controller.close(); }
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}
globalThis.fetch = async (_url, init) => {
  assert.ok(encoder.encode(init.body).length >= 920000);
  sends++;
  return upstream();
};
const start = () => ctx.fetch('/v1/chat/completions', { method: 'POST', body, headers });
async function request() {
  const t = performance.now();
  const response = await start();
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.split('"content":"a"').length - 1, deltas);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  return performance.now() - t;
}
const wave = () => Promise.all(Array.from({ length: 6 }, request));
await wave();
await ctx.flush();
global.gc();
const base = process.memoryUsage().heapUsed;
const held = await Promise.all([start(), start()]);
await delay(5);
global.gc();
const heldHeap = process.memoryUsage().heapUsed - base;
assert.ok(heldHeap < 1024 * 1024, `Two paused streams retained ${heldHeap} bytes after GC`);
await Promise.all(held.map(r => r.body.cancel()));
await ctx.flush();
global.gc();
sends = 0;
const times = [];
const cpu = process.cpuUsage();
for (let i = 0; i < 20; i++) {
  times.push(...await wave());
  await ctx.flush();
}
const { user, system } = process.cpuUsage(cpu);
assert.equal(sends, times.length);
console.log({ mode, bytes: body.length, completed: sends, cpuMs: (user + system) / 1000 / sends,
  peakMiB: process.resourceUsage().maxRSS / 1024, heldHeapMiB: heldHeap / 1048576,
  p95: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1] });
