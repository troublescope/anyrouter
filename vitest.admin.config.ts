import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte({ configFile: "./admin/svelte.config.js" })],
  resolve: { conditions: ["browser"] },
  test: {
    environment: "happy-dom", include: ["admin/test/**/*.test.ts"],
    coverage: { include: ["admin/src/*.{ts,svelte}"], reporter: ["text", "json-summary"] },
  },
});
