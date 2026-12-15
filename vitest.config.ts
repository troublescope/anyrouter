import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => ({
  test: { include: ["test/**/*.test.ts"] },
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.toml" },
    miniflare: {
      bindings: {
        PROVIDER_API_KEYS: JSON.stringify({ "test-openai": "fake-openai", "test-anthropic": "fake-anthropic", "test-freepi": "fake-freepi" }),
        ADMIN_CREDENTIALS_KEY: "FhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhY=",
        ADMIN_USERNAME: "admin",
        ADMIN_PASSWORD: "test-admin-password",
        // Keep startup feed fetches separate from mocked provider requests.
        TEST_MIGRATIONS: [...await readD1Migrations("./migrations"), {
          name: 'test_pricing_clock', queries: ['UPDATE pricing_sync SET next_sync=unixepoch()+86400'],
        }],
      },
    },
  })],
}));
