// Run from the repository root. Build outside the measured process.
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'anyrouter-stream-'));
try {
  const outfile = join(dir, 'bench.mjs');
  await build({
    entryPoints: ['scripts/stream-load.mjs'], bundle: true, platform: 'node', format: 'esm', outfile,
    alias: { 'cloudflare:workers': './cloudflare-stub.ts', 'cloudflare:sockets': './cloudflare-sockets-stub.ts' },
  });
  for (const mode of ['tie', 'long']) {
    const run = spawnSync(process.execPath, ['--expose-gc', outfile, mode], { stdio: 'inherit' });
    if (run.status !== 0) throw run.error ?? new Error(`${mode} benchmark failed`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
