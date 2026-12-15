import { test, expect, type Page } from "@playwright/test";
import { populated, traffic } from "../admin/test/fixture";
import { createRequire } from "node:module";
const axe = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const keys = new Set(Object.keys(createRequire(import.meta.url)("../messages/en.json")));

async function audit(page: Page) {
  const issues = await page.evaluate(async () => {
    const result = await (window as any).axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa"], elementRef:true });
    // WCAG 1.4.3 exempts logotypes. Keep all other rules on the complete logo.
    for (const issue of result.violations) if (issue.id === "color-contrast") {
      issue.nodes = issue.nodes.filter((node:any) => !node.element.matches('.brand[role="img"] .wordmark > span'));
    }
    result.violations = result.violations.filter((issue:any) => issue.nodes.length);
    return result.violations.map((v: any) => [v.id, v.nodes.slice(0, 4).map((n: any) => n.target)]);
  });
  expect.soft(issues).toEqual([]);
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  expect.soft(await page.locator('.segments button').evaluateAll(buttons => buttons.filter(button => {
    const range = document.createRange();
    range.selectNodeContents(button);
    return range.getClientRects().length > 1 || button.scrollWidth > button.clientWidth;
  }).map(button => button.textContent))).toEqual([]);
  if (page.viewportSize()!.width < 768) {
    expect.soft(await page.locator("button:visible,summary:visible").evaluateAll(items => items.filter(item => {
      const box = item.getBoundingClientRect();
      return box.width < 44 || box.height < 44;
    }).map(item => [item.textContent?.trim(), item.className]))).toEqual([]);
  }
  const text = await page.locator("body").innerText();
  expect.soft(text.split(/\W+/).filter(word => keys.has(word.toLowerCase()))).toEqual([]);
  expect.soft(await page.locator(".stat-label").evaluateAll(labels => labels.filter(label => label.scrollWidth > label.clientWidth || label.clientHeight > 22).map(label => label.textContent))).toEqual([]);
}

for (const width of [360, 390, 768, 1280]) for (const theme of ["light", "dark"] as const) for (const lang of ["en", "id"]) {
  test(`${width} ${theme} ${lang}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(({ theme, lang }) => {
      localStorage.setItem("anyrouter-theme", theme);
      localStorage.setItem("PARAGLIDE_LOCALE", lang);
    }, { theme, lang });
    await page.route("**/admin/api/**", route => route.fulfill({ json: populated }));
    await page.route("**/admin/api/traffic*", route => route.fulfill({ json: traffic }));
    await page.route('**/admin/api/costs*', route => route.fulfill({json: {
      today: 0.012, week: 0.36, month: 1.21,
      daily: [{name:'2026-12-14',tokens:4500,cost:0.012,unknown:1}],
      models: [{name:'openai/gpt-4o',tokens:4500,cost:0.012}], keys: [{name:'Development',tokens:4500,cost:0.012}],
      recent: [{id:'req',created_at:1797310000,model:'openai/gpt-4o',provider:'openrouter',status:200,token_name:'Development',
        input_tokens:4500,output_tokens:10,cache_write_tokens:0,cost_usd:null,estimated:1}],
    }}));
    await page.goto("./");
    await page.locator(".traffic").waitFor();
    await page.addScriptTag({ path: axe });
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (let i = 0; i < 9; i++) {
      if (width < 768) {
        await page.locator(".rail-menu-btn").click();
        if (!i) {
          const drawer = page.locator("dialog.drawer");
          await expect(drawer).toHaveAttribute("aria-modal", "true");
          await expect(drawer.locator("nav button")).toHaveCount(9);
          expect(await drawer.locator("nav button").evaluateAll(items => items.map(item => item.clientHeight))).toEqual(Array(9).fill(48));
          expect(await drawer.locator("nav").evaluate(nav => nav.scrollHeight-nav.clientHeight)).toBe(0);
          await audit(page);
          if (width === 390) await page.screenshot({path:info.outputPath("drawer.png")});
        }
      }
      const button = page.locator("nav:visible button").nth(i);
      const title = (await button.locator(".nav-left").innerText()).trim();
      await button.click();
      if (width < 768) await expect(page.locator(".drawer")).toHaveCount(0);
      await expect(page.locator("main h1").first()).toHaveText(title);
      await expect(page.locator(".wires .curve")).toHaveCount(i === 0 ? 3 : 0);
      if (i === 0 && lang === "en" && (width === 390 || width === 1280)) {
        await expect(page.locator(".brand svg")).toHaveAttribute("aria-hidden","true");
        await expect(page.locator(".brand")).toHaveAccessibleName(/^any\s?router$/);
        await expect(page.locator(".brand svg rect")).toHaveCSS("fill",theme === "dark" ? "rgb(15, 59, 51)" : "rgb(215, 243, 236)");
        await expect(page.locator(".brand svg g")).toHaveCSS("stroke",theme === "dark" ? "rgb(25, 195, 163)" : "rgb(11, 143, 120)");
        await expect(page.locator(".brand .wordmark")).toHaveText("anyrouter");
        await expect(page.locator(".brand .wordmark")).toHaveCSS("font-size","17px");
        await expect(page.locator(".brand .wordmark span")).toHaveCSS("color",theme === "dark" ? "rgb(25, 195, 163)" : "rgb(11, 143, 120)");
        await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content",theme === "dark" ? "#0e0f11" : "#fafafa");
        await page.locator(width === 390 ? ".rail" : ".rail-top").screenshot({path:info.outputPath("header.png")});
      }
      await audit(page);
      await page.screenshot({ path: info.outputPath(`${i}.png`), fullPage: true, animations: "disabled" });
    }
    expect(errors).toEqual([]);
  });
}

test('costs use the selected currency and manual edits keep USD rates', async ({ page }) => {
  await page.route('**/admin/api/**', route => route.fulfill({ json: populated }));
  await page.route('**/admin/api/traffic*', route => route.fulfill({ json: traffic }));
  await page.route('**/admin/api/costs*', route => route.fulfill({json: {
    today:1,week:2,month:3,daily:[],models:[],keys:[],recent:[],
  }}));
  let price = { model_id:'chat', provider:'', source:'litellm', input_per_m:1, output_per_m:5, is_override:0 };
  await page.route('**/admin/api/pricing', route => {
    if (route.request().method() === 'PUT') {
      price = {...route.request().postDataJSON(),source:'manual',is_override:1};
      return route.fulfill({ status:204 });
    }
    return route.fulfill({json:[price]});
  });
  await page.goto('./');
  await page.getByRole('button',{name:'Cost & Usage'}).click();
  await page.getByRole('button',{name:'IDR'}).click();
  await page.getByLabel('IDR per USD').fill('15000');
  await page.getByLabel('IDR per USD').blur();
  await expect(page.locator('.stat-value').first()).toContainText('15,000');
  await page.getByRole('button',{name:'Manage prices'}).click();
  await page.getByRole('button',{name:'Edit',exact:true}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Input',{exact:true}).fill('2.5');
  await dialog.getByRole('button',{name:'Save changes'}).click();
  await expect(page.getByRole('cell',{name:'manual'})).toBeVisible();
  expect(price).toMatchObject({model_id:'chat', input_per_m:2.5,output_per_m:5,cache_read_per_m:null,cache_write_per_m:null});
});

async function attached(page:Page) {
  const endpoints = await page.locator('.flow').evaluate(flow => {
    const bounds = flow.getBoundingClientRect();
    const pills = (selector:string) => [...flow.querySelectorAll(selector)].map(el=>el.getBoundingClientRect());
    const sources = pills('.left button'), targets = pills('.nodes:not(.left) button');
    return [...flow.querySelectorAll<SVGPathElement>('.curve')].map(path=>{
      const a = path.getPointAtLength(0), b = path.getPointAtLength(path.getTotalLength());
      const mid = path.getPointAtLength(path.getTotalLength()/2);
      const chip = path.parentElement!.querySelector<SVGGElement>('g[transform]')?.transform.baseVal.getItem(0).matrix;
      return sources.some(r=>Math.abs(r.right-bounds.left-a.x)<.1 && Math.abs(r.top+r.height/2-bounds.top-a.y)<=10) &&
        targets.some(r=>Math.abs(r.left-bounds.left-b.x)<.1 && Math.abs(r.top+r.height/2-bounds.top-b.y)<=10) &&
        (!chip || Math.hypot(chip.e-mid.x,chip.f-mid.y)<.2);
    });
  });
  expect(endpoints).toEqual([true,true,true]);
}

for (const width of [390,1280]) for (const theme of ['light','dark']) for (const lang of ['en','id']) {
  test(`router strip ${width} ${theme} ${lang}`,async({page},info)=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(({theme,lang})=>{
      localStorage.setItem('PARAGLIDE_LOCALE',lang);
      localStorage.setItem('anyrouter-theme',theme);
    },{theme,lang});
    const config={...populated,keys:[{...populated.keys[0],label:'Opencode'}]};
    const row={...traffic.rows[1],keyId:'k',providerId:'@no-provider',code:'no_provider',count:4,errors:4,priced:0,cost:0,target:'jarvis/chat',latest:1700000000};
    const log={...traffic.logs[0],terminalId:row.providerId,routerKeyId:'k',errorCode:row.code,httpStatus:503,attempts:[],requestId:'rejected'};
    let rejected=false;
    await page.route('**/admin/api/config*',r=>r.fulfill({json:config}));
    await page.route('**/admin/api/traffic*',r=>r.fulfill({json:rejected?{...traffic,rows:[...traffic.rows,row],logs:[log,...traffic.logs]}:traffic}));
    const shot=(name:string)=>page.screenshot({path:info.outputPath(`${name}.png`),fullPage:true,animations:'disabled'});
    const strip=page.locator('.rejections');
    const pop=page.locator('.popover');
    const checkPlacement=async()=>{
      await expect(pop).toBeVisible();
      const rect=(await pop.boundingBox())!;
      expect(rect.width).toBeLessThanOrEqual(width*.9+1);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x+rect.width).toBeLessThanOrEqual(width);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.y+rect.height).toBeLessThanOrEqual(901);
    };
    await page.goto('./');
    await expect(page.locator('.curve')).toHaveCount(3);
    await expect(strip).toHaveCount(0);
    await expect(page.locator('.manage')).toHaveText(lang==='en'?'Manage providers →':'Kelola penyedia →');
    await shot('normal');
    rejected=true;
    await page.reload();
    await expect(strip).toBeVisible();
    expect((await strip.boundingBox())!.height).toBe(44);
    await expect(page.locator('.curve[stroke-dasharray],.nodes .router')).toHaveCount(0);
    await expect(page.locator('.left i.failing')).toHaveCount(1);
    await expect(page.locator('.flow [role=img]')).toHaveAccessibleName(lang==='en'?/4 requests rejected by router/:/4 permintaan ditolak router/);
    expect(await page.locator('.left .heading span').filter({hasText:'Opencode'}).evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight)).toBe(true);
    await shot('rejections');
    await strip.click();
    await checkPlacement();
    await expect(pop).toContainText('Jarvis AI · chat');
    await shot('reasons');
    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);
    await strip.click();
    await page.mouse.click(2,2);
    await expect(pop).toHaveCount(0);
    await strip.click();
    await pop.locator('td button').click();
    await expect(page.locator('.scope-chip')).toHaveText(lang==='en'?'Filtered: Router rejections ×':'Difilter: Penolakan router ×');
    await expect(page.locator('.stat-value').first()).toHaveText('4');
    await expect(page.locator('.stat-sub').last()).toContainText(lang==='en'?'No billable requests':'Tidak ada permintaan berbayar');
    await expect(page.locator('.trace')).toHaveCount(1);
    await shot('filtered');
    await page.getByRole('slider').hover({position:{x:1,y:10}});
    await checkPlacement();
    await expect(pop).toContainText(lang==='en'?'· 0 requests · 0 errors · avg -':'· 0 permintaan · 0 kesalahan · rata-rata -');
    await shot('tooltip');
    await page.locator('.scope-chip').click();
    await expect(page.locator('.trace')).toHaveCount(3);
  });
}

test('filtered Xingchi traffic at 390px keeps node geometry and the chip in flow', async ({page}, info) => {
  await page.setViewportSize({width:390,height:900});
  const config = {...populated,accounts:populated.accounts.map((account,i)=>i ? account : {...account,label:'Xingchi-1'})};
  await page.route('**/admin/api/config*',r=>r.fulfill({json:config}));
  await page.route('**/admin/api/traffic*',r=>r.fulfill({json:traffic}));
  await page.goto('./');
  const node = page.locator('.nodes button[title="Xingchi-1"]');
  await expect(node).toBeVisible();
  const positions = () => page.locator('.nodes button').evaluateAll(nodes => nodes.map(node => {
    const rect=node.getBoundingClientRect(), flow=node.closest('.flow')!.getBoundingClientRect();
    return {x:rect.x-flow.x,y:rect.y-flow.y,w:rect.width,h:rect.height};
  }));
  const initial = await positions();
  await node.click();
  const chip = page.locator('.scope-chip');
  await expect(chip).toContainText('Filtered: Xingchi-1');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect(chip).toHaveCSS('position','static');
  await expect(node).toHaveCSS('outline-style','solid');
  expect(await positions()).toEqual(initial);
  for (const [i,a] of initial.entries()) for (const b of initial.slice(i+1)) {
    expect(a.x+a.w<=b.x || b.x+b.w<=a.x || a.y+a.h<=b.y || b.y+b.h<=a.y).toBe(true);
  }
  const box = (await chip.boundingBox())!;
  expect(box.y+box.height).toBeLessThanOrEqual((await page.locator('.traffic').boundingBox())!.y);
  await page.screenshot({path:info.outputPath('filtered-xingchi-390.png'),fullPage:true,animations:'disabled'});
});

for (const width of [390,1280]) for (const theme of ['light','dark']) {
  test(`flow drag ${width} ${theme}`, async ({page},info)=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(value=>localStorage.setItem('anyrouter-theme',value),theme);
    const config = {...populated,accounts:populated.accounts.map((a,i)=>({...a,label:i?'Freepi Personal':'AgentRouter Primary'}))};
    await page.route('**/admin/api/config*',r=>r.fulfill({json:config}));
    await page.route('**/admin/api/traffic*',r=>r.fulfill({json:traffic}));
    await page.goto('./');
    const pill = page.locator('.nodes button[title="AgentRouter Primary"]');
    const reset = page.getByRole('button',{name:'Reset layout'});
    await expect(page.locator('.dashboard-stack > .scope')).toContainText('Last 1h · Tokens saved');
    await expect(reset).toHaveCount(0);
    await expect(pill).toBeVisible();
    expect(await pill.locator('.heading span').evaluate(el=>el.scrollHeight<=el.clientHeight)).toBe(true);
    await pill.click();
    await expect(page.locator('.scope-chip')).toContainText('AgentRouter Primary');
    await pill.click();
    await page.locator('.traffic').screenshot({path:info.outputPath('auto.png')});
    const grip = (await pill.locator('.grip').boundingBox())!;
    const initial = await pill.getAttribute('style');
    await page.mouse.move(grip.x+10,grip.y+12);
    await page.mouse.down();
    for (const delta of [8,16,24]) {
      await page.mouse.move(grip.x+10-delta,grip.y+12+delta/2);
      await attached(page);
    }
    await page.mouse.up();
    await expect(pill).toHaveAttribute('aria-pressed','false');
    await expect(reset).toBeVisible();
    await expect(page.locator('.traffic header .reset + .manage')).toBeVisible();
    const moved = await pill.getAttribute('style');
    expect(moved).not.toBe(initial);
    await page.mouse.move(0,0);
    await page.locator('.traffic').screenshot({path:info.outputPath('dragged.png')});
    await page.addScriptTag({path:axe});
    await audit(page);
    await page.reload();
    await expect(pill).toHaveAttribute('style',moved!);
    await pill.press('Space');
    await pill.press('ArrowLeft');
    await attached(page);
    await expect(pill).not.toHaveAttribute('style',moved!);
    await pill.press('Escape');
    await expect(pill).toHaveAttribute('style',moved!);
    const source = page.locator('.left button').first();
    await source.press('Enter');
    await source.press('ArrowRight');
    await source.press('Enter');
    await expect(source).toHaveCSS('left','8px');
    await attached(page);
    await page.setViewportSize({width:width===390?1280:390,height:900});
    await expect(reset).toHaveCount(0);
    await page.setViewportSize({width,height:900});
    await reset.click();
    await expect(pill).toHaveAttribute('style',initial!);
    await expect(reset).toHaveCount(0);
  });
}

test.describe('touch grip',()=>{
  test.use({hasTouch:true,viewport:{width:390,height:740}});
  test('only drags via the grip; the pill scrolls and taps filter',async({page})=>{
    await page.route('**/admin/api/config*',r=>r.fulfill({json:populated}));
    await page.route('**/admin/api/traffic*',r=>r.fulfill({json:traffic}));
    await page.goto('./');
    const pill=page.locator('.left button').first();
    await pill.tap();
    await expect(pill).toHaveAttribute('aria-pressed','true');
    await pill.tap();
    const client = await page.context().newCDPSession(page);
    async function swipe(selector:string,dx:number,dy:number) {
      const box=(await pill.locator(selector).boundingBox())!;
      const touch = (type:'touchStart'|'touchMove'|'touchEnd',f:number)=>client.send('Input.dispatchTouchEvent',{
        type,touchPoints:type==='touchEnd'?[]:[{x:box.x+8+dx*f,y:box.y+8+dy*f}]
      });
      await touch('touchStart',0);
      for (const f of [.25,.5,.75,1]) await touch('touchMove',f);
      await touch('touchEnd',1);
    }
    await swipe('.grip',32,0);
    await expect(pill).toHaveCSS('left','32px');
    await attached(page);
    const top=(await pill.boundingBox())!.y;
    await swipe('.heading',0,-72);
    await expect.poll(async()=>(await pill.boundingBox())!.y).toBeLessThan(top-10);
    await expect(pill).toHaveCSS('left','32px');
  });
});

test('switches EN to ID and back across all production pages without missing translations', async ({page}) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({width:1280,height:900});
  await page.route('**/admin/api/**', route => route.fulfill({json:populated}));
  await page.route('**/admin/api/traffic*', route => route.fulfill({json:traffic}));
  await page.route('**/admin/api/costs*', route => route.fulfill({json:{today:null,week:null,month:null,daily:[],models:[],keys:[],recent:[]}}));
  await page.goto('./');
  for (const lang of ['id','en']) {
    await page.getByRole('button',{name:lang.toUpperCase(),exact:true}).click();
    await expect(page.locator('html')).toHaveAttribute('lang',lang);
    const catalog = createRequire(import.meta.url)(`../messages/${lang}.json`);
    const titles = ['sidebar_dashboard','cost_title','sidebar_agent_setup','sidebar_providers','sidebar_models',
      'sidebar_combos','sidebar_router_keys','sidebar_webfetch','token_saver_title'];
    for (const key of titles) {
      await page.locator('nav:visible button').filter({hasText:catalog[key]}).click();
      await expect(page.locator('main h1').first()).toHaveText(catalog[key]);
      if (key === 'sidebar_dashboard') await page.locator('.wires').waitFor();
      const text = await page.evaluate(() => [document.title,document.body.innerText,
        ...Array.from(document.querySelectorAll('[aria-label],[title],[placeholder]')).flatMap(el =>
          ['aria-label','title','placeholder'].map(attr => el.getAttribute(attr)))].join('\n'));
      expect(text.split(/\W+/).filter(word => keys.has(word.toLowerCase()))).toEqual([]);
      expect(text).not.toMatch(/\bundefined\b|missing translation|\{\w+\}|\bm\.\w+_\w+/i);
    }
  }
  expect(errors).toEqual([]);
});

test.describe("mobile workflows", () => {
  test.use({ viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });
  test.beforeEach(async ({ page }) => {
    await page.route("**/admin/api/config*", route => route.fulfill({ json: populated }));
    await page.route("**/admin/api/traffic*", route => route.fulfill({ json: traffic }));
    await page.goto("./");
    await page.locator(".wires").waitFor();
    await page.addScriptTag({ path: axe });
  });
  async function visit(page: Page, name: string) {
    await page.locator(".rail-menu-btn").click();
    await page.getByRole("navigation").getByRole("button", { name, exact: true }).click();
    await expect(page.locator("main h1").first()).toHaveText(name);
  }
  test("drawer and palette restore focus and navigate with keys", async ({ page }) => {
    const trigger = page.locator(".rail-menu-btn");
    await trigger.click();
    const close = page.getByRole("button", { name:"Close menu" });
    await expect(page.getByRole("navigation").getByRole("button",{name:"Providers"})).toHaveAccessibleDescription(/Failing\s*2/);
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name:"More actions" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("dialog :focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Control+k");
    await expect(page.locator("dialog input")).toBeFocused();
    await audit(page);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.locator("main h1")).toHaveText("Agents");
  });
  test("drawer pins controls on short screens and restores focus after dismissal", async ({page}) => {
    const trigger = page.locator(".rail-menu-btn");
    const drawer = page.locator("dialog.drawer");
    await page.setViewportSize({width:360,height:640});
    await trigger.click();
    const nav = drawer.locator("nav");
    expect(await nav.evaluate(n => n.scrollHeight-n.clientHeight)).toBe(0);
    expect(await drawer.evaluate(el => el.getAnimations().length)).toBe(0);
    await page.setViewportSize({width:360,height:500});
    const footer = drawer.locator("footer");
    const position = await footer.boundingBox();
    expect(await nav.evaluate(n => { n.scrollTop = n.scrollHeight; return n.scrollTop; })).toBeGreaterThan(0);
    expect(await footer.boundingBox()).toEqual(position);
    await page.mouse.click(350,200);
    await expect(trigger).toBeFocused();
    await page.emulateMedia({reducedMotion:"no-preference"});
    await trigger.click();
    await expect(drawer).toHaveCSS("animation-duration","0.2s");
    await drawer.getByRole("button",{name:"Close menu"}).click();
    await expect(trigger).toBeFocused();
  });
  test("drawer confirms cache clearing and logout separately", async ({page}) => {
    await page.locator(".rail-menu-btn").click();
    const drawer = page.locator("dialog.drawer");
    await drawer.getByRole("button",{name:"More actions"}).click();
    await drawer.getByRole("button",{name:"Clear cache"}).click();
    const modal = page.locator("dialog:not(.drawer)");
    await audit(page);
    await modal.getByRole("button",{name:"Clear cache"}).click();
    await expect(drawer).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("anyrouter:data:v1"))).toBeNull();
    await drawer.getByRole("button",{name:"Log out"}).click();
    await modal.getByRole("button",{name:"Cancel"}).click();
    await expect(drawer.getByRole("button",{name:"Log out"})).toBeFocused();
    await drawer.getByRole("button",{name:"Log out"}).click();
    await modal.getByRole("button",{name:"Log out"}).click();
    await expect(page.locator(".rail-menu-btn")).toBeFocused();
    await expect(page.getByRole("alert")).toContainText("Local cache cleared");
  });
  test("keyboard users can trace a successful request and inspect a failure", async ({ page }) => {
    const toggle = page.locator(".trace").first();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".detail").first()).toContainText("gpt-4o SSE");
    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await page.locator(".trace").last().press("Enter");
    await expect(page.locator(".detail")).toContainText("rate_limited");
  });
  test("edits a built-in prefix without replacing the saved API key", async ({ page }) => {
    await page.route("**/admin/api/config*", route => route.fulfill({ json: { ...populated,
      accounts: [{ ...populated.accounts[0], provider: "xingchi", prefix: "old" }] } }));
    await page.route("**/admin/api/accounts/North", route => route.fulfill({ json: { id: "North" } }));
    await page.reload();
    await page.locator(".wires").waitFor();
    await visit(page, "Providers");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const prefix = page.getByLabel("Model prefix (optional)");
    await expect(prefix).toHaveValue("old");
    await prefix.fill("");
    await expect(page.getByText(/Example ID: xingchi\//)).toBeVisible();
    await prefix.fill("xc");
    const saved = page.waitForRequest(request => request.method() === "PATCH");
    await page.getByRole("button", { name: "Save & close" }).click();
    const body = (await saved).postDataJSON();
    expect(body.prefix).toBe("xc");
    expect(body).not.toHaveProperty("apiKey");
  });
  test("scrolls providers under a fixed search and configures a custom Responses URL", async ({ page }) => {
    const providers = ["openai", "anthropic", "openrouter", "agentrouter", "opencode", "freepi", "fortytwo", "megaseek", "nvidia", "openai-compatible", "anthropic-compatible"];
    await page.route("**/admin/api/config*", route => route.fulfill({ json: { ...populated, providers } }));
    await page.route("**/admin/api/accounts/fetch-models", route => route.fulfill({ json: { models: [{ id: "openrouter:deepsek" }] } }));
    await page.reload();
    await page.locator(".wires").waitFor();
    await visit(page, "Providers");
    await page.getByRole("button", { name: "Add provider", exact: true }).click();
    const search = page.getByRole("searchbox", { name: "Search providers" });
    const list = page.getByRole("radiogroup", { name: "Provider" });
    await expect(list.getByRole("radio")).toHaveCount(providers.length);
    const top = (await search.boundingBox())!.y;
    expect(await list.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; })).toBeGreaterThan(0);
    expect((await search.boundingBox())!.y).toBe(top);
    await search.fill("compatible");
    await search.press("ArrowDown");
    await expect(list.getByRole("radio", { checked: true })).toContainText("OpenAI-compatible");
    await page.getByLabel("Model prefix (optional)").fill("lab");
    await page.locator('[name="base_url"]').fill("https://example.org/v1/responses");
    await page.locator('[name="apiKey"]').fill("test-key");
    await page.getByText("Auto-configure and fetch models").click();
    await expect(page.locator('[name="base_url"]')).toHaveValue("https://example.org/v1");
    await expect(page.getByText(/Example ID: lab\/deepsek/)).toBeVisible();
    await expect(page.locator('select:has(option[value="responses"])')).toHaveValue("responses");
  });
  test("copies endpoint and shell-specific install commands", async ({ page }) => {
    await visit(page, "Agents");
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await page.locator("#setup-tool").selectOption("codex");
    await page.getByRole("button", { name: /\/v1\/responses/ }).click();
    await expect.poll(clipboard).toBe("/v1/responses");
    for (const shell of ["Bash", "PowerShell"]) {
      await page.getByText(shell, { exact: true }).click();
      await page.getByRole("button", { name: "Copy install command" }).click();
      await expect.poll(clipboard).toContain(shell === "Bash" ? "curl -fsSL" : "Invoke-WebRequest");
      expect(await clipboard()).toContain("/skills/anyrouter-webfetch/SKILL.md");
    }
  });
  test("inspects a connection, filters a provider and clears on the background", async ({ page }) => {
    const card = page.locator(".traffic");
    const line = card.locator(".hit").first();
    await line.click();
    await expect(card.locator(".popover")).toContainText(/Desktop → South.*74 requests.*Errors 5.*1.9s/);
    await page.keyboard.press("Escape");
    await expect(card.locator(".popover")).toHaveCount(0);
    await line.press("Enter");
    await expect(card.locator(".popover")).toBeVisible();
    await card.locator(".nodes button").filter({hasText:"South"}).click();
    await expect(card.locator(".metrics b").first()).toHaveText("74");
    await expect(page.locator(".trace")).toHaveCount(1);
    await card.locator(".background").click({position:{x:5,y:5}});
    await expect(page.locator(".trace")).toHaveCount(2);
    await expect(card.locator(".pulse")).toHaveCount(0);
  });
  test('uses the same range for provider badges and tiles',async({page})=>{
    const south = page.locator('.nodes button[title="South"]');
    await expect(south).toContainText('Slow');
    const rows = [{...traffic.rows[0]!, count:100,errors:38,providerLatency:1000}];
    await page.route('**/traffic?range=24h',r=>r.fulfill({json:{...traffic,rows}}));
    await page.getByText('24h',{exact:true}).click();
    await expect(south).toContainText('Failing');
    await expect(page.locator('.stats-grid')).toContainText('38.0%');
    await page.getByText('1h',{exact:true}).click();
    await expect(south).toContainText('Slow');
  });
  test("animates a newly completed stream along its connection once", async ({page}) => {
    await page.clock.install();
    let open = true;
    const stream = {requestId:"live",keyId:"k",providerId:"North",startedAt:Date.now()};
    await page.route("**/traffic?range=24h", route => route.fulfill({json:{...traffic,
      streams:open ? [stream] : [], events:open ? [] : [{...stream,attempts:[{accountId:"North",status:200,latencyMs:1000}]}]
    }}));
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.getByText("24h",{exact:true}).click();
    await expect(page.locator(".streaming")).toHaveCount(1);
    open = false;
    await page.clock.fastForward(5100);
    const dot = page.locator("circle.pulse");
    await expect(dot).toHaveCount(1);
    await expect(page.locator(".streaming")).toHaveCount(0);
    const start = Number(await dot.getAttribute('cx'));
    await page.clock.runFor(800);
    expect(Number(await dot.getAttribute('cx'))-start).toBeGreaterThan(20);
    await page.clock.fastForward(5100);
    await expect(dot).toHaveCount(0);
  });
  test("expands Other and selects a previously grouped key", async ({page}) => {
    const rows = Array.from({length:7},(_,i) => ({...traffic.rows[0],keyId:`k${i}`,providerId:`p${i}`,count:i+1}));
    await page.route("**/traffic?range=24h", route => route.fulfill({json:{...traffic,rows}}));
    await page.getByText("24h",{exact:true}).click();
    await page.locator(".left button").filter({hasText:"+3 more"}).click();
    await page.getByRole("dialog").getByText(/k0/).click();
    await expect(page.locator(".left [aria-pressed=true]")).toContainText("k0");
    await expect(page.locator(".metrics b").first()).toHaveText("1");
    await audit(page);
  });
  test("filters traffic and logs together, supports range changes and tooltips", async ({ page }) => {
    const card = page.locator(".traffic");
    const total = card.locator(".metrics b").first();
    const all = traffic.rows.reduce((sum,row) => sum+row.count,0);
    await expect(page.locator(".stat-value").first()).toHaveText(String(all));
    await expect(total).toHaveText(String(all));
    expect(await card.locator(".left .count").evaluateAll(nodes => nodes.reduce((n,node) => n+Number(node.textContent),0))).toBe(all);
    await expect(card.locator(".nodes:not(.left)")).toContainText("182ms");
    await expect(card.locator(".nodes:not(.left)")).toContainText("1.9s");
    expect(await page.locator(".trace").first().evaluate(row => {
      const [model,status,meta] = Array.from(row.children,el => el.getBoundingClientRect());
      return [model.left === meta.left, status.left > model.left, meta.top > status.top, meta.top > model.top];
    })).toEqual([true,true,true,true]);
    const key = card.locator(".left").getByRole("button", { name: /Mobile/ });
    await key.click();
    await expect(total).toHaveText(String(traffic.rows.reduce((sum,row) => sum+(row.keyId === "k" ? row.count : 0),0)));
    await expect(page.locator(".trace")).toHaveCount(1);
    await key.click();
    await expect(total).toHaveText(String(all));
    await expect(page.locator(".trace")).toHaveCount(2);
    await card.getByRole("button",{name:"Provider",exact:true}).click();
    await expect(card.locator(".legend")).toContainText("North");
    await card.getByRole("slider").hover();
    await expect(card.locator("output")).toContainText("· avg ");
    await card.getByRole("slider").click();
    await expect(card.locator("output")).toContainText("· avg ");
    const extra = { ...traffic.rows[0]!, bucket: 40, count: 7, errors: 1 };
    await page.route("**/traffic?range=7d", route => route.fulfill({ json: {
      ...traffic, size:42, step:14400, rows:[...traffic.rows,extra], logs:[...traffic.logs,{...traffic.logs[0],requestId:"older"}]
    }}));
    await page.getByText("7d",{exact:true}).click();
    await expect(total).toHaveText(String(all+7));
    await expect(page.locator(".stat-value").first()).toHaveText(String(all+7));
    await expect(page.locator(".panel-header .scope")).toContainText(`${all+7} requests`);
    await expect(page.locator(".trace")).toHaveCount(3);
    expect(await card.locator(".left .count").evaluateAll(nodes => nodes.reduce((n,node) => n+Number(node.textContent),0))).toBe(all+7);
  });
  test('isolates a broken chart, keeps logs visible and recovers on retry',async({page})=>{
    let broken = true;
    await page.route('**/traffic?range=24h',route=>route.fulfill({json:broken ? {...traffic,streams:{}} : traffic}));
    await page.getByText('24h',{exact:true}).click();
    await expect(page.locator('.traffic')).toContainText('This card couldn’t render.');
    await expect(page.locator('.trace').first()).toBeVisible();
    await expect(page.locator('.stat-value').first()).toBeVisible();
    broken = false;
    await page.locator('.traffic').getByRole('button',{name:'Retry'}).click();
    await expect(page.locator('.wires')).toBeVisible();
  });
  test('renders Indonesian labels and interpolated errors from the production catalog',async({page})=>{
    await page.route('**/admin/api/traffic*',route=>route.fulfill({status:503,json:{error:{message:'Offline'}}}));
    await page.locator('.rail-menu-btn').click();
    await page.getByRole('button',{name:'ID',exact:true}).click();
    await expect(page.locator('main h1').first()).toHaveText('Ringkasan');
    await expect(page.getByText('Lalu lintas gagal dimuat: Offline').first()).toBeVisible();
  });
  test("shows traffic failures instead of empty totals and retries", async ({ page }) => {
    let calls = 0;
    await page.route("**/admin/api/traffic*", route => {
      calls++;
      return route.fulfill({ status: 503, json: { error: { message: "Database temporarily unavailable" } } });
    });
    await page.goto("/admin/");
    await expect(page.getByText("Couldn’t load traffic: Database temporarily unavailable").first()).toBeVisible();
    await expect(page.getByText("No data yet")).toHaveCount(0);
    await page.getByRole("button", { name: "Retry" }).first().click();
    await expect.poll(() => calls).toBeGreaterThan(1);
  });
  test("keeps traffic on Overview and checks edit and confirmation dialogs", async ({ page }) => {
    await expect(page.locator(".traffic")).toBeVisible();
    for (const [name, action] of [["Routes", "Create route"], ["Providers", "Add provider"], ["Router keys", "Create key"], ["Router keys", "Revoke"], ["WebFetch", "Remove Search"]]) {
      await visit(page, name);
      if (name === "Routes") {
        await expect(page.locator(".traffic")).toHaveCount(0);
        await audit(page);
      }
      const trigger = page.getByRole("button", { name: action, exact: true });
      await trigger.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await audit(page);
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    }
  });
  test("WebFetch only removes the selected key on confirmation", async ({ page }) => {
    const deleted: string[] = [];
    await page.route("**/admin/api/settings/**", route => {
      if (route.request().method() === "DELETE") deleted.push(route.request().url());
      return route.fulfill({ json: {} });
    });
    await visit(page, "WebFetch");
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("button", { name: "Clear stored keys", exact: true }).click();
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Remove Search" }).click();
    expect(deleted).toEqual([]);
    await page.locator("dialog .danger").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(deleted).toEqual([expect.stringMatching(/\/f$/)]);
  });
  test("scoped key creation keeps the one-time value out of cache", async ({ page }) => {
    let body;
    await page.route("**/admin/api/keys", route => {
      body = route.request().postDataJSON();
      return route.fulfill({ json: { id: "test", secret: "fixture-only-value" } });
    });
    await visit(page, "Router keys");
    await page.getByRole("button", { name: "Create key" }).click();
    await page.locator("#key-label").fill("Editor");
    await page.getByRole("checkbox", { name: "default" }).check();
    await page.locator("dialog button[type=submit]").click();
    await expect(page.locator(".key-value")).toHaveValue("fixture-only-value");
    expect(body).toEqual({ label: "Editor", allowedModels: ["default"] });
    await page.keyboard.press("Escape");
    await expect(page.locator(".key-value")).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("fixture-only-value");
  });
});
