// Fails the build when any m.<key> referenced in admin/src is missing from
// messages/en.json or messages/id.json. Also reports dead dictionary keys
// (defined but never referenced) as warnings.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = fileURLToPath(new URL("../admin/src", import.meta.url));
const messagesDir = fileURLToPath(new URL("../messages", import.meta.url));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "paraglide") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(svelte|ts)$/.test(name)) out.push(full);
  }
  return out;
}

const used = new Set();
for (const file of walk(srcDir)) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(/\bt\(\s*["']([\w.]+)["']/g)) used.add(match[1]);
  for (const match of text.matchAll(/\bm\.([a-zA-Z0-9_]+)\b/g)) {
    if (!["slice", "id", "enabled", "startsWith", "length"].includes(match[1])) {
      used.add(match[1]);
    }
  }
}

const dict = {};
for (const lang of ["en", "id"]) {
  dict[lang] = JSON.parse(readFileSync(join(messagesDir, `${lang}.json`), "utf8"));
}

const problems = [];
for (const key of new Set([...used, ...Object.keys(dict.en), ...Object.keys(dict.id)])) {
  for (const lang of ["en", "id"]) {
    if (!(key in dict[lang])) problems.push(`missing in ${lang}.json: ${key}`);
    else if (!dict[lang][key].trim() || dict[lang][key].trim().toLowerCase() === key.toLowerCase()) problems.push(`empty or raw in ${lang}: ${key}`);
  }
}

const dead = [...Object.keys(dict.en)].filter((k) => !used.has(k)).sort();
for (const key of dead) console.warn(`unused key (ok to delete): ${key}`);

if (problems.length) {
  console.error(`\ni18n check failed:\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`i18n ok: ${used.size} keys used, both languages complete, ${dead.length} unused.`);
