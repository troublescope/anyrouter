import { defineConfig } from "vitest/config";

// Node-pool config for pure unit tests (no Cloudflare runtime). Termux's
// workerd cannot start the cloudflare-pool (EPIPE); use:
//   npx vitest run test/<file>.test.ts --config vitest.unit.config.ts
export default defineConfig({ test: { pool: "forks" } });
