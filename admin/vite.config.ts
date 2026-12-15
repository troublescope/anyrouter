import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

// Pack literal translations and simple placeholders together. Paraglide still
// handles ICU, plural rules and any messages requiring special formatting.
const [en,id] = ['en','id'].map(lang => JSON.parse(readFileSync(new URL(`../messages/${lang}.json`, import.meta.url), 'utf8')));
const simple = (text:unknown) => typeof text === 'string' && !/[{}]/.test(text.replace(/\{\w+\}/g,''));
const keys = Object.keys(en).filter(key => simple(en[key]) && simple(id[key]));
const catalog = gzipSync(JSON.stringify(keys.map(key => [en[key],id[key]])), {level:9}).toString('base64');
const styles = readFileSync(new URL('./src/styles.css', import.meta.url), 'utf8');
const tokens = [...new Set(styles.match(/--[a-z][\w-]*(?=\s*:)/g))];

export default defineConfig({
  build: { target:'esnext', modulePreload:false },
  plugins: [
    {
      name: 'compact-theme-properties',
      apply: 'build', enforce: 'pre',
      transform(code, id) {
        if (!/\/admin\/src\/.*\.(svelte|ts|css)$/.test(id)) return;
        return code.replace(/--[a-z][\w-]*(?=\s*:|\s*[,\)])/g, name => {
          const index = tokens.indexOf(name);
          return index < 0 ? name : `--${index.toString(36)}`;
        });
      },
    },
    paraglideVitePlugin({
      project: "../project.inlang",
      outdir: "./src/paraglide",
      strategy: ["localStorage", "preferredLanguage", "baseLocale"],
      outputStructure: "message-modules",
      emitTsDeclarations: true,
      emitGitIgnore: false,
    }),
    // Share the locale lookup across generated message functions. Keep explicit
    // locale overrides and evaluate the active locale on every call.
    {
      name: 'share-message-locale',
      apply: 'build',
      resolveId(id) { if (id === 'virtual:message-locale') return '\0message-locale'; },
      load(id) {
        if (id === '\0message-locale') return `import { getLocale, experimentalStaticLocale } from '/src/paraglide/runtime.js';
          export const localeFor = options => experimentalStaticLocale ?? options?.locale ?? getLocale();
          const bytes = Uint8Array.from(atob('${catalog}'), c => c.charCodeAt(0));
          const strings = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
          export const message = index => (inputs,options) => strings[index][localeFor(options)==='id'?1:0]
            .replace(/\\{(\\w+)\\}/g, (_,key) => inputs?.[key]);`;
      },
      transform(code, id) {
        if (!id.includes('/paraglide/messages/') || !code.includes('experimentalStaticLocale ?? options.locale ?? getLocale()')) return;
        const key = code.match(/export const (\w+) = /)?.[1];
        const index = key ? keys.indexOf(key) : -1;
        if (index >= 0) return `import { message } from 'virtual:message-locale'; export const ${key} = /* @__PURE__ */ message(${index});`;
        return `import { localeFor } from 'virtual:message-locale';\n` + code
          .replace('experimentalStaticLocale ?? options.locale ?? getLocale()', 'localeFor(options)');
      },
    },
    svelte(),
  ],
});
