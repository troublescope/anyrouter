import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Traffic from "../src/Traffic.svelte";
import { populated, traffic } from "./fixture";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function mount(reduced = false) {
  const disconnect = vi.fn();
  let visible: (value: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    disconnect = disconnect;
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
      visible = value => cb([{ isIntersecting: value }]);
    }
    observe() { visible(true); }
  });
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const onAgents = vi.fn();
  return { ...render(Traffic, { config: populated, onAgents }), disconnect, onAgents, hide: () => visible(false) };
}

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
  const api = vi.fn().mockResolvedValueOnce(Response.json(traffic)).mockResolvedValueOnce(Response.json({...traffic,events}));
  vi.stubGlobal("fetch",api);
  const {container, hide, unmount, disconnect} = mount(reduced);
  await vi.advanceTimersByTimeAsync(10);
  expect(container.querySelectorAll(".curve")).toHaveLength(3);
  expect(container.querySelectorAll(".pulse")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(15000);
  expect(container.querySelectorAll(".pulse.failed")).toHaveLength(reduced ? 0 : 1);
  expect(container.querySelectorAll(".flash")).toHaveLength(reduced ? 0 : 1);
  hide();
  await vi.advanceTimersByTimeAsync(30000);
  expect(api).toHaveBeenCalledTimes(2);
  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(api.mock.calls[1]![1].signal.aborted).toBe(true);
});
