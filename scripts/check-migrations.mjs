import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';

// Wrangler exits successfully even when it lists outstanding migrations.
const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1','migrations','list','DB','--remote'], {
  encoding:'utf8', stdio:['ignore','pipe','inherit'],
});
if (result.error) throw result.error;
const output = stripVTControlCharacters(result.stdout);
console.log(output);
if (result.status !== 0 || !/^(?:✅ )?No migrations to apply!$/m.test(output) || output.includes('Migrations to be applied:')) {
  throw new Error('Remote D1 has pending migrations or Wrangler could not confirm migration state.');
}
