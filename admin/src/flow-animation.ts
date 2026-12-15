import type { connectionFlow } from './connection-flow';
import type { newDots } from './traffic';

type Dot = ReturnType<typeof newDots>[number];
type Graph = ReturnType<typeof connectionFlow>;
const svg = <K extends keyof SVGElementTagNameMap>(tag:K) => document.createElementNS('http://www.w3.org/2000/svg',tag);

// Only this layer owns playback. Svelte can reorder or regroup edges at any time.
export function animation(layer:SVGGElement, pending:(dots:Dot[])=>void, debug?:HTMLElement) {
  let graph:Graph;
  let running = false, reduced = false, time = 0, last = 0, frame = 0;
  let received = 0, spawned = 0, merged = 0, dropped = 0;
  let queue:Dot[] = [];
  const active = new Map<SVGCircleElement,Dot>();
  const flashes = new Map<string,{path:SVGPathElement; dot:Dot; until:number}>();
  const line = (dot:Dot) => graph.curves.find(l => l.id === graph.connections.get(dot.line));

  function draw() {
    for (const [circle,dot] of active) {
      const progress = (time-dot.delay)/dot.duration;
      if (progress>=1) { circle.remove(); active.delete(circle); continue; }
      const position = line(dot)!.sample(progress*(dot.failed ? .85 : 1));
      circle.setAttribute('cx',String(position.x));
      circle.setAttribute('cy',String(position.y));
      circle.style.opacity = String(Math.min(1,(1-progress)*5));
    }
    for (const [key,f] of flashes) {
      if (time>=f.until) { f.path.remove(); flashes.delete(key); continue; }
      f.path.setAttribute('d',line(f.dot)!.path);
      f.path.style.opacity = String((f.until-time)/400);
    }
    if (import.meta.env.DEV && debug) debug.textContent = `Events received: ${received} · Dots spawned: ${spawned} · Merged: ${merged} · Dots dropped: ${dropped} · Active dots: ${active.size}`;
  }
  function tick(now:number) {
    frame = 0;
    time += Math.max(0,now-last);
    last = now;
    while (queue.length && queue[0]!.delay<=time) {
      const dot = queue.shift()!;
      // Start at actual display time, even after a long main-thread stall.
      dot.delay = time;
      const color = dot.failed ? 'var(--danger)' : 'var(--accent)';
      if (active.size<20) {
        const circle = svg('circle');
        circle.setAttribute('class', dot.failed ? 'pulse failed' : 'pulse');
        circle.setAttribute('r','4');
        circle.style.fill = color;
        layer.append(circle);
        active.set(circle,dot);
        spawned++;
      } else {
        const key = dot.line+dot.failed;
        const path = flashes.get(key)?.path ?? svg('path');
        path.style.stroke = color;
        path.setAttribute('stroke-width','5');
        path.setAttribute('fill','none');
        layer.append(path);
        flashes.set(key,{path,dot,until:time+400});
        merged++;
      }
    }
    draw();
    if (!queue.length && !active.size && !flashes.size) pending([]);
    else frame = requestAnimationFrame(tick);
  }
  function schedule() {
    if (running && !frame && (queue.length || active.size || flashes.size)) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  function pause() { running = false; cancelAnimationFrame(frame); frame = 0; }
  return {
    layout(next:Graph) { graph = next; draw(); },
    play(enabled:boolean, reduceMotion:boolean) {
      pause();
      reduced = reduceMotion;
      if (reduced) {
        dropped += queue.length + active.size;
        queue = []; active.clear(); flashes.clear(); pending([]); layer.replaceChildren(); draw();
      }
      running = enabled && !reduced;
      schedule();
    },
    enqueue(batch:Dot[]) {
      if (!batch.length) return;
      received += batch.filter(dot => dot.id.endsWith(':0')).length;
      if (reduced) { draw(); return; }
      queue.push(...batch.map(dot => ({...dot,delay:dot.delay+time})));
      const paths = [...queue,...active.values(),...[...flashes.values()].map(f=>f.dot)];
      pending([...new Map(paths.map(dot=>[dot.line,dot])).values()]);
      queue.sort((a,b) => a.delay-b.delay);
      schedule();
    },
    pause,
  };
}
