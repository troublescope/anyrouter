// Run with node scripts/generate-icons.mjs after installing Playwright Chromium.
import { chromium } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../admin/public/", import.meta.url);
const mark = await readFile(new URL("favicon.svg", root), "utf8");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(`<style>body{margin:0}svg{display:block;width:100%}</style>${mark}`);
  for (const [size, name] of [[32,"favicon-32.png"],[180,"apple-touch-icon.png"]]) {
    await page.setViewportSize({width:size,height:size});
    await writeFile(new URL(name, root), await page.screenshot({omitBackground:true}));
  }
} finally {
  await browser.close();
}
