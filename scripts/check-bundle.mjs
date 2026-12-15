import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from 'node:path';

for (const root of ['admin/src','messages','admin/dist']) {
  for (const name of readdirSync(root,{recursive:true})) {
    if (!/\.(svelte|html|ts|js|css|json)$/.test(name)) continue;
    const file = join(root,name);
    const text = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file));
    if (/\ufffd|\u00c3[\x80-\xbf]|\u00c2[\x80-\xbf]|\u00e2[\x80-\xbf\u20ac\u2020]|\u00f0\u0178/.test(text)) {
      throw new Error(`Corrupt text in ${file}`);
    }
  }
}

const baseline = 265117 + 42573; // Vite production JS + CSS at 70390d8
const assets = new URL("../admin/dist/assets/", import.meta.url);
const bytes = readdirSync(assets).filter(name => /\.(css|js)$/.test(name))
  .reduce((sum, name) => sum + statSync(new URL(name, assets)).size, 0);
console.log(`Admin JS + CSS: ${bytes} bytes, budget ${baseline * 1.1}`);
if (!bytes || bytes > baseline * 1.1) process.exitCode = 1;
