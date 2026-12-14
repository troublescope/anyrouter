import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4173/admin/";
export default defineConfig({
  testDir: "e2e", timeout: 90000, workers: 2, fullyParallel: true,
  use: { baseURL, reducedMotion: "reduce", timezoneId: "UTC" },
  webServer: { command: "vite preview admin --base /admin/ --host 127.0.0.1 --port 4173 --strictPort", url: baseURL },
});
