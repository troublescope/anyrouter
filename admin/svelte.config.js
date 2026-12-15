import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

export default {
  compilerOptions: { cssHash: ({ css, hash }) => `s${hash(css)}` },
  preprocess: vitePreprocess(),
};
