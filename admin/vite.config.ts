import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  build: { target:'esnext', modulePreload:false },
  plugins: [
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
          export const message = (en,id) => (_,options) => localeFor(options)==='id' ? id : en;`;
      },
      transform(code, id) {
        if (!id.includes('/paraglide/messages/') || !code.includes('experimentalStaticLocale ?? options.locale ?? getLocale()')) return;
        // Only plain literal translations can share the entire function. Keep
        // generated formatters for substitutions, plural rules and ICU messages.
        const plain = code.match(/export const (\w+) = [^\n]+\(\(inputs = \{\}, options = \{\}\) => \{\s*void inputs;\s*const locale = [^\n]+\s*if \(locale === "id"\) return [^\n]*?\(("(?:[^"\\]|\\.)*")\)\s*return [^\n]*?\(("(?:[^"\\]|\\.)*")\)\s*\}\);\s*$/);
        if (plain) return `import { message } from 'virtual:message-locale'; export const ${plain[1]} = /* @__PURE__ */ message(${plain[3]},${plain[2]});`;
        return `import { localeFor } from 'virtual:message-locale';\n` + code
          .replace('experimentalStaticLocale ?? options.locale ?? getLocale()', 'localeFor(options)');
      },
    },
    svelte(),
  ],
});
