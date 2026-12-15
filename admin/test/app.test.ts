import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import App from "../src/App.svelte";
import { empty, populated, traffic } from "./fixture";
import { getProviderHealth } from "../src/health";
import StatTile from "../src/StatTile.svelte";
import { within } from "@testing-library/svelte";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); vi.useRealTimers(); });

function mockConfig(data = populated) {
  const api = vi.fn(async (_url: string, _init: RequestInit) => Response.json(data));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
    url.includes("/traffic?") ? Response.json(traffic) : api(url, init));
  return api;
}

async function openPage(name: string, data = populated) {
  const api = mockConfig(data);
  render(App);
  await screen.findByText("Manage providers", { exact: false });
  await fireEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name }));
  await screen.findByRole('heading',{level:1,name});
  return api;
}

it.each([empty, populated])("navigates every workspace and updates page titles", async data => {
  await openPage("Agents", data);
  const nav = within(screen.getByRole("navigation"));
  for (const name of ["Agents", "Providers", "Models", "Routes", "Router keys", "WebFetch", "Token Saver", "Overview"]) {
    await fireEvent.click(nav.getByRole("button", { name }));
    expect((await screen.findByRole("heading", { level: 1, name })).textContent).toBe(name);
    expect(document.title).toContain(name);
  }
});

it("keeps Overview cards visible on traffic failures and offers retry", async () => {
  let trafficCalls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/traffic?")) {
      trafficCalls++;
      return Response.json({ error: { message: "Database temporarily unavailable" } }, { status: 503 });
    }
    return Response.json(populated);
  });
  render(App);
  await screen.findAllByText(/Couldn’t load traffic: Database temporarily unavailable/);
  expect(screen.getAllByRole("button", { name: "Retry" }).length).toBeGreaterThan(0);
  expect(screen.getByLabelText("Requests").textContent).not.toContain("No data yet");
  await fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
  await vi.waitFor(() => expect(trafficCalls).toBeGreaterThanOrEqual(2));
});

it('requires confirmation before clearing only the credential hold', async()=>{
  const api=await openPage('Providers',{...populated,accounts:[{...populated.accounts[0]!,needsReauth:true,cooldownStatus:403,cooldownUntilMs:Date.now()+60000}]});
  expect(screen.getByText(/Credentials rejected · HTTP 403 · \d+s/)).toBeTruthy();
  const retry=screen.getByRole('button',{name:'Retry now'});
  await fireEvent.click(retry);
  await fireEvent.click(within(screen.getByRole('dialog')).getByText('Cancel'));
  expect(api.mock.calls.some(([url])=>url.includes('reset-cooldown'))).toBe(false);
  await fireEvent.click(retry);
  await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Retry now'}));
  expect(api.mock.calls.some(([url])=>url.endsWith('/North/reset-cooldown?scope=credentials'))).toBe(true);
});

it("suspends background polling while editing settings", async () => {
  vi.useFakeTimers();
  const api = mockConfig();
  render(App);
  await vi.advanceTimersByTimeAsync(100);
  await fireEvent.click(screen.getByRole("button", { name: "Token Saver" }));
  await vi.advanceTimersByTimeAsync(20000);
  expect(api).toHaveBeenCalledTimes(1);
});

it("preserves a weighted route when reordering and surfaces save failures", async () => {
  const routes = [{ accountId: "North", upstreamModel: "a", weight: 2 }, { accountId: "South", upstreamModel: "b", weight: 3 }];
  const api = await openPage("Routes", { ...populated, combos: [{ id: "weighted", strategy: "weighted", enabled: true, routes }] });
  api.mockResolvedValueOnce(Response.json({ error: { message: "Save failed" } }, { status: 503 }));
  await fireEvent.click(screen.getAllByRole("button", { name: "Move down" })[0]!);
  await screen.findByText("Save failed");
  expect(JSON.parse(String(api.mock.calls[1]?.[1].body))).toMatchObject({ strategy: "weighted", routes: routes.toReversed() });
});

it("generates agent configuration for Responses and Messages", async () => {
  await openPage("Agents");
  await fireEvent.change(screen.getByLabelText("Coding tools"), { target: { value: "codex" } });
  expect(document.querySelector("pre")?.textContent).toContain('wire_api = "responses"');
  await fireEvent.change(screen.getByLabelText("Coding tools"), { target: { value: "claude" } });
  expect(JSON.parse(document.querySelector("pre")!.textContent!)).toEqual({ env: { ANTHROPIC_BASE_URL: location.origin, ANTHROPIC_MODEL: "default" } });
});

it("uses the selected client and model for the prompt and probe without embedding the key", async () => {
  const api = await openPage("Agents", { ...populated, discoveredModels: ["default", "oa/muse"] });
  await fireEvent.change(screen.getByLabelText("Coding tools"), { target: { value: "codex" } });
  await fireEvent.change(screen.getByLabelText("Model or route"), { target: { value: "oa/muse" } });
  await fireEvent.input(screen.getByLabelText(/Router key for/), { target: { value: "ar_private" } });
  await fireEvent.click(screen.getByText("AI agent"));
  const prompt = document.querySelector("pre")!.textContent!;
  expect(prompt).toContain('model = "oa/muse"');
  expect(prompt).toContain("/v1/responses");
  expect(prompt).not.toContain("ar_private");
  api.mockResolvedValueOnce(Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ready" }] }] }));
  await fireEvent.click(screen.getByText("Test connection"));
  await screen.findByText(/Reply: "ready"/);
  expect(api.mock.calls.at(-1)?.[0]).toBe("/v1/responses");
  expect(JSON.parse(String(api.mock.calls.at(-1)?.[1].body))).toMatchObject({ model: "oa/muse", input: "Reply with ok." });
  await fireEvent.change(screen.getByLabelText("Coding tools"), { target: { value: "claude" } });
  expect(screen.queryByText(/Reply: "ready"/)).toBeNull();
  api.mockResolvedValueOnce(Response.json({ content: [] }));
  await fireEvent.click(screen.getByText("Test connection"));
  await screen.findByText(/No text reply/);
  expect(api.mock.calls.at(-1)?.[0]).toBe("/v1/messages");
});

it("withholds setup snippets and tests until a model is available", async () => {
  await openPage("Agents", empty);
  expect(screen.queryByText("Copy configuration")).toBeNull();
  expect(screen.getByText("Test connection").closest("button")?.disabled).toBe(true);
});

it("validates token caps before saving and reports server failures", async () => {
  const api = await openPage("Token Saver");
  const old = document.querySelector("[name=oldCap]")!;
  const form = document.querySelector("form")!;
  await fireEvent.input(old, { target: { value: "8192" } });
  await fireEvent.submit(form);
  expect(document.activeElement).toBe(old);
  expect(api).toHaveBeenCalledTimes(1);
  await fireEvent.input(old, { target: { value: "1024" } });
  await fireEvent.click(screen.getByRole("switch"));
  api.mockResolvedValueOnce(Response.json({ error: { message: "Settings unavailable" } }, { status: 503 }));
  await fireEvent.submit(form);
  await screen.findByText("Settings unavailable");
  expect(JSON.parse(String(api.mock.calls[1]?.[1].body))).toMatchObject({ enabled: false, oldCap: 1024 });
});

it("filters request errors by upstream model", async () => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private cb: IntersectionObserverCallback) {}
    observe() { this.cb([{ isIntersecting: true } as IntersectionObserverEntry],this as unknown as IntersectionObserver); }
    disconnect() {}
  });
  vi.stubGlobal("fetch", async (url:string) => Response.json(url.includes("traffic") ? traffic : populated));
  render(App);
  await screen.findByText("429");
  await fireEvent.click(screen.getByRole("button", { name: "Errors" }));
  expect(screen.queryByText("200")).toBeNull();
  expect(screen.getByText("429")).toBeTruthy();
  const filter = screen.getByRole("searchbox");
  await fireEvent.input(filter, { target: { value: "unknown" } });
  expect(screen.queryByText("429")).toBeNull();
  await fireEvent.input(filter, { target: { value: "GPT-4O" } });
  expect(screen.getByText("429")).toBeTruthy();
});

it("combines capability and text filters", async () => {
  await openPage("Models", { ...populated, modelMetadata: { "openai/gpt-4o": { supportsVision: true } } });
  await fireEvent.click(screen.getByRole("button", { name: "Free" }));
  expect(screen.queryByText("openai/gpt-4o")).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: /^vision$/i }));
  expect(screen.getByText("openai/gpt-4o")).toBeTruthy();
  await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "missing" } });
  expect(screen.queryByText("openai/gpt-4o")).toBeNull();
});

it("distinguishes missing measurements from zero", async () => {
  const tile = render(StatTile, { label: "Requests", value: null });
  expect(screen.getByText("—")).toBeTruthy();
  await tile.rerender({ value: 0 });
  expect(screen.getByText("0")).toBeTruthy();
  expect(document.querySelector(".sparkline")).toBeNull();
});

it("uses per-account evidence and supersedes old probe failures", () => {
  const account = populated.accounts[0]!;
  const probe = { checkedAt: 1, ok: false, status: 500, latencyMs: 1, modelCount: 0 };
  expect(getProviderHealth(account).health).toBe("idle");
  expect(getProviderHealth(account, probe).health).toBe("dead");
  expect(getProviderHealth(account, probe, populated.recentLogs).health).toBe("ok");
  expect(getProviderHealth({ ...account, id: "other" }, undefined, populated.recentLogs).health).toBe("idle");
  expect(getProviderHealth({ ...account, cooldownUntilMs: Date.now() + 60000 }, undefined, populated.recentLogs).health).toBe("dead");
});

it.each([empty, populated])("loads config and shows the corresponding overview", async data => {
  mockConfig(data);
  render(App);
  expect(document.querySelector('[aria-busy=true]')).toBeTruthy();
  await screen.findByText("Manage providers", { exact: false });
  await vi.waitFor(() => expect(document.querySelector('[aria-busy=true]')).toBeNull());
});

it("pauses polling when hidden and cleans up", async () => {
  vi.useFakeTimers();
  const api = mockConfig();
  const { unmount } = render(App);
  await vi.advanceTimersByTimeAsync(15100);
  expect(api).toHaveBeenCalledTimes(2);
  const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(15100);
  expect(api).toHaveBeenCalledTimes(2);
  visibility.mockRestore();
  unmount();
  await vi.advanceTimersByTimeAsync(15100);
  expect(api).toHaveBeenCalledTimes(2);
});

it("respects Retry-After and cancels pending initial retries on unmount", async () => {
  vi.useFakeTimers();
  const api = vi.fn(async () => Response.json({ error: { message: "Try later" } }, { status: 429, headers: { "Retry-After": "8" } }));
  vi.stubGlobal("fetch", api);
  const { unmount } = render(App);
  await vi.advanceTimersByTimeAsync(7999);
  expect(api).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(api).toHaveBeenCalledTimes(2);
  unmount();
  await vi.advanceTimersByTimeAsync(9000);
  expect(api).toHaveBeenCalledTimes(2);
});
