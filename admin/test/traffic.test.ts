import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Traffic from "../src/Traffic.svelte";
import { animation } from '../src/flow-animation';
import { connectionFlow } from '../src/connection-flow';
import { newDots } from '../src/traffic';
import { populated, traffic } from "./fixture";
import { unavailable } from '../../src/admin/contracts';
import { getProviderHealth } from '../src/health';

it('shows router rejections separately from real connections and provider health',async()=>{
  const row={...traffic.rows[0]!,providerId:unavailable,errors:2,target:'agentrouter/deepseek-v4.1-flash',reason:'Check credentials.'};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({...traffic,rows:[row]})));
  const {container}=mount();
  await screen.findByText('No provider available');
  expect(container.querySelectorAll('.curve,.nodes button')).toHaveLength(0);
  expect(container.querySelector('.badge')).toBeNull();
  await fireEvent.click(container.querySelector('.rejections')!);
  await screen.findByText(/Check credentials/);
  expect(container.querySelector('.popover')!.textContent).toContain('AgentRouter · deepseek-v4.1-flash');
  expect(container.querySelector('.popover')!.textContent).toContain(row.reason);
  const good=populated.recentLogs[0]!;
  expect(getProviderHealth(populated.accounts[0]!,undefined,[{...good,httpStatus:503,errorCode:'no_provider',attempts:[]},good]).health).toBe('ok');
});

it('clamps the details above a bottom-right anchor and dismisses on Escape and outside taps',async()=>{
  const row={...traffic.rows[0]!,providerId:unavailable,errors:2};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({...traffic,rows:[row]})));
  const {container}=mount();
  const strip=await screen.findByRole('button',{name:/rejected by router/});
  vi.spyOn(strip,'getBoundingClientRect').mockReturnValue(new DOMRect(innerWidth-60,innerHeight-50,60,44));
  await fireEvent.click(strip);
  const panel=container.querySelector<HTMLElement>('.popover')!;
  vi.spyOn(panel,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,300,200));
  await fireEvent(window,new Event('resize'));
  expect(panel.style.left).toBe(`${innerWidth-308}px`);
  expect(panel.style.top).toBe(`${innerHeight-258}px`);
  await fireEvent.keyDown(window,{key:'Escape'});
  expect(panel.isConnected).toBe(false);
  await fireEvent.click(strip);
  await fireEvent.pointerDown(document.body);
  expect(container.querySelector('.popover')).toBeNull();
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function mount(reduced = false, initiallyVisible = true) {
  const disconnect = vi.fn();
  let visible: (value: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    disconnect = disconnect;
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
      visible = value => cb([{ isIntersecting: value }]);
    }
    observe() { visible(initiallyVisible); }
  });
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const onAgents = vi.fn();
  return { ...render(Traffic, { config: populated, onAgents }), disconnect, onAgents, hide: () => visible(false), show:()=>visible(true) };
}

it('aborts a stalled fetch at 10 seconds, backs off without overlap and resumes at 5 seconds',async()=>{
  vi.useFakeTimers();
  let stale!: (response:Response)=>void;
  const api = vi.fn().mockImplementationOnce(()=>new Promise<Response>(resolve=>stale=resolve))
    .mockImplementation(async()=>new Response(null,{status:503}));
  vi.stubGlobal('fetch',api);
  mount();
  await vi.advanceTimersByTimeAsync(9999);
  expect(api).toHaveBeenCalledTimes(1);
  const signal = api.mock.calls[0]![1].signal;
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  stale(Response.json(traffic));
  for (const seconds of [5,10,30,60,60]) {
    const calls = api.mock.calls.length;
    expect(screen.getByText(`Live paused, retrying in ${seconds}s`)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(seconds*1000-1);
    expect(api).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(api).toHaveBeenCalledTimes(calls+1);
  }
  api.mockImplementation(async()=>Response.json(traffic));
  await fireEvent.click(screen.getByText('Retry'));
  await vi.advanceTimersByTimeAsync(5001);
  expect(api).toHaveBeenCalledTimes(8);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('cancels an in-flight poll when the tab becomes hidden and resumes from its cursor',async()=>{
  vi.useFakeTimers();
  const api = vi.fn().mockResolvedValueOnce(Response.json({...traffic,cursor:42})).mockImplementation(()=>new Promise(()=>{}));
  vi.stubGlobal('fetch',api);
  const {unmount}=mount();
  await vi.advanceTimersByTimeAsync(5010);
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(70000);
  hidden.mockRestore();
  expect(api.mock.calls[1]![1].signal.aborted).toBe(true);
  expect(api).toHaveBeenCalledTimes(2);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(1);
  expect(api.mock.calls[2]![1].headers['X-Traffic-Cursor']).toBe('42');
  unmount();
  expect(api.mock.calls[2]![1].signal.aborted).toBe(true);
});

it("loads Overview and range changes offscreen without polling", async () => {
  vi.useFakeTimers();
  const api = vi.fn(async () => Response.json(traffic));
  vi.stubGlobal("fetch", api);
  const { show } = mount(false, false);
  await vi.advanceTimersByTimeAsync(10);
  expect(api).toHaveBeenCalledTimes(1);
  await fireEvent.click(screen.getByText("7d"));
  await vi.advanceTimersByTimeAsync(15000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(api).toHaveBeenLastCalledWith("/admin/api/traffic?range=7d", expect.anything());
  expect(screen.queryByText("Loading traffic…")).toBeNull();
  show();
  await vi.advanceTimersByTimeAsync(6000);
  expect(api).toHaveBeenCalledTimes(3);
});

it("loads, retries an error, then directs an empty workspace to Agents", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(Response.json({...traffic,rows:[]})));
  const { onAgents } = mount();
  expect(screen.getByText("Loading traffic…")).toBeTruthy();
  await fireEvent.click(await screen.findByText("Retry"));
  await screen.findByText(/No traffic yet/);
  await fireEvent.click(screen.getByText(/Agents/));
  expect(onAgents).toHaveBeenCalledOnce();
});

it.each([true,false])("animates only new events and stops offscreen, reduced motion %s", async reduced => {
  vi.useFakeTimers();
  const events = [{requestId:"new",keyId:"k",attempts:[{accountId:"North",latencyMs:25,status:503}]}];
  const next = {...traffic, rows:traffic.rows.map(r=>({...r,count:r.count*2})), events};
  const api = vi.fn().mockResolvedValueOnce(Response.json(traffic)).mockImplementation(()=>Promise.resolve(Response.json(next)));
  vi.stubGlobal("fetch",api);
  const {container, hide, show, unmount, disconnect} = mount(reduced);
  await vi.advanceTimersByTimeAsync(10);
  expect(container.querySelectorAll(".curve")).toHaveLength(3);
  expect(container.querySelectorAll(".pulse")).toHaveLength(0);
  const count = Number(container.querySelector('.wires text')!.textContent);
  await vi.advanceTimersByTimeAsync(5200);
  expect(Number(container.querySelector('.wires text')!.textContent)).toBe(count*2);
  expect(container.querySelectorAll(".pulse.failed")).toHaveLength(reduced ? 0 : 1);
  const dot = container.querySelector('.pulse');
  const x = dot?.getAttribute('cx');
  hide();
  await vi.advanceTimersByTimeAsync(30000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(dot?.getAttribute('cx')).toBe(x);
  show();
  await vi.advanceTimersByTimeAsync(200);
  expect(container.querySelector('.pulse')).toBe(dot);
  if (!reduced) expect(Number(dot?.getAttribute('cx'))).toBeGreaterThan(Number(x));
  await vi.advanceTimersByTimeAsync(5100);
  expect(container.querySelectorAll('.pulse')).toHaveLength(0);
  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(api.mock.calls[1]![1].signal.aborted).toBe(true);
});

it.each([12,160])('renders every attempt in a %i event poll, merging overflow and following live paths', async n=>{
  vi.useFakeTimers();
  const layer = document.createElementNS('http://www.w3.org/2000/svg','g');
  const debug = document.createElement('div');
  const player = animation(layer,()=>{},debug);
  const events = Array.from({length:n},(_,i)=>({requestId:String(i),keyId:'k',attempts:[{accountId:'North',latencyMs:2400,status:200}]}));
  player.layout(connectionFlow(traffic,500));
  player.play(true,false);
  player.enqueue(newDots([...events,...events],new Set()));
  await vi.advanceTimersByTimeAsync(200);
  const dot = layer.querySelector('circle')!;
  const y = Number(dot.getAttribute('cy'));
  player.layout(connectionFlow({...traffic},500,null,{'keyId:k':{x:0,y:0}}));
  expect(layer.querySelector('circle')).toBe(dot);
  expect(Number(dot.getAttribute('cy'))).toBeLessThan(y);
  await vi.advanceTimersByTimeAsync(2000);
  expect(layer.querySelectorAll('circle').length).toBeLessThanOrEqual(20);
  if(n>20) expect(layer.querySelector('path')).toBeTruthy();
  await vi.advanceTimersByTimeAsync(5000);
  const counts = debug.textContent!.match(/\d+/g)!.map(Number);
  expect(counts[0]).toBe(n);
  expect(counts[1]!+counts[2]!).toBe(n);
  expect(counts.slice(3)).toEqual([0,0]);
  expect(layer.childElementCount).toBe(0);
  player.pause();
});
