import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import App from "../src/App.svelte";
import { populated, traffic } from "./fixture";

const setLocale = vi.hoisted(() => vi.fn());
vi.mock("../src/paraglide/runtime.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/paraglide/runtime.js")>(), setLocale,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

async function openDrawer(config = populated) {
  vi.stubGlobal("fetch", async (url:string) => Response.json(url.includes("traffic?") ? traffic : config));
  vi.stubGlobal("matchMedia", (query:string) => ({matches:query.includes("reduce"), addEventListener:vi.fn(), removeEventListener:vi.fn()}));
  const {container} = render(App);
  await screen.findByText(/Manage providers/);
  const trigger = container.querySelector<HTMLButtonElement>(".rail-menu-btn")!;
  await fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog");
  const menu = within(dialog);
  const close = menu.getByRole("button",{name:"Close menu"});
  return {trigger,dialog,menu,close};
}

it.each(["button","backdrop","swipe","Escape"])("returns focus after %s dismissal", async method => {
  const {trigger,dialog,close} = await openDrawer();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(close);
  if (method === "button") await fireEvent.click(close);
  if (method === "backdrop") await fireEvent.click(dialog,{clientX:380});
  if (method === "Escape") await fireEvent(dialog,new Event("cancel", {cancelable:true}));
  if (method === "swipe") {
    await fireEvent.pointerDown(dialog,{clientX:250,clientY:100,pointerId:1});
    await fireEvent.pointerUp(dialog,{clientX:220,clientY:210,pointerId:1});
    expect(dialog.isConnected).toBe(true);
    await fireEvent.pointerDown(dialog,{clientX:250,clientY:100,pointerId:2});
    await fireEvent.pointerUp(dialog,{clientX:50,clientY:105,pointerId:2});
  }
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(trigger);
});

it("wraps focus and marks the selected page, provider failures and route count", async () => {
  const {menu,close,trigger} = await openDrawer();
  const more = menu.getByRole("button", {name:"More actions"});
  await fireEvent.keyDown(close,{key:"Tab",shiftKey:true});
  expect(document.activeElement).toBe(more);
  await fireEvent.keyDown(more,{key:"Tab"});
  expect(document.activeElement).toBe(close);
  const provider = menu.getByRole("button",{name:"Providers"});
  expect(provider.querySelector(".nav-meta")?.textContent).toMatch(/Failing\s*2/);
  expect(provider.querySelector(".failing")).toBeTruthy();
  expect(menu.getByRole("button",{name:"Routes"}).querySelector(".nav-meta")?.textContent?.trim()).toBe("1");
  expect(menu.getByRole("button",{current:"page"}).textContent).toContain("Overview");
  await fireEvent.click(provider);
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await fireEvent.click(trigger);
  expect(within(screen.getByRole("dialog")).getByRole("button",{current:"page"}).textContent).toContain("Providers");
});

it("distinguishes a slow account from a failing account", async () => {
  const {menu} = await openDrawer({...populated, accounts:populated.accounts.slice(0,1),
    recentLogs:populated.recentLogs.map(log => ({...log,latencyMs:3500}))});
  expect(menu.getByTitle("Slow").classList.contains("failing")).toBe(false);
});

it("switches themes and language, and requires confirmation to log out", async () => {
  const {menu} = await openDrawer();
  await fireEvent.click(menu.getByRole("button",{name:"ID"}));
  expect(setLocale).toHaveBeenCalledWith("id");
  await fireEvent.click(menu.getByRole("button",{name:"Switch to dark mode"}));
  expect(document.documentElement.dataset.theme).toBe("dark");
  const logout = menu.getByRole("button",{name:"Log out"});
  await fireEvent.click(logout);
  await fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
  expect(localStorage.getItem("anyrouter:data:v1")).toBeTruthy();
  await fireEvent.click(logout);
  const modal = screen.getByRole("dialog",{name:"Log out"});
  await fireEvent.click(within(modal).getByRole("button",{name:"Log out"}));
  expect(localStorage.getItem("anyrouter:data:v1")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
