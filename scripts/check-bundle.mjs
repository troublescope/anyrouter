import { readdirSync, statSync } from "node:fs";

const baseline = 265117 + 42573; // Vite production JS + CSS at 70390d8
const assets = new URL("../admin/dist/assets/", import.meta.url);
const bytes = readdirSync(assets).filter(name => /\.(css|js)$/.test(name))
  .reduce((sum, name) => sum + statSync(new URL(name, assets)).size, 0);
console.log(`Admin JS + CSS: ${bytes} bytes, budget ${baseline * 1.1}`);
if (!bytes || bytes > baseline * 1.1) process.exitCode = 1;
