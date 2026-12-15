// Read-only checks against https://anyrouter.thekai.workers.dev/admin/api/.
// Requires ADMIN_PASSWORD in the process environment. ADMIN_USERNAME defaults to admin.
// Never log credentials, headers or response bodies.
const password = process.env.ADMIN_PASSWORD;
if (!password) throw new Error('Set ADMIN_PASSWORD in the process environment.');
const username = process.env.ADMIN_USERNAME || 'admin';
const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
const base = 'https://anyrouter.thekai.workers.dev/admin/api/';

async function check(path, valid) {
  let status;
  try {
    const response = await fetch(base + path, {
      headers: { authorization, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    status = response.status;
    if (status === 200 && valid(await response.json())) {
      console.log(`PASS ${path} HTTP 200`);
      return;
    }
  } catch { /* Intentionally omit exception details and payloads. */ }
  console.error(`FAIL ${path} ${status ? `HTTP ${status}` : 'request failed'}`);
  process.exitCode = 1;
}

await check('config', data => Array.isArray(data.accounts) && Array.isArray(data.keys));
for (const [range,size,step] of [['1h',30,120],['24h',48,1800],['7d',42,14400]]) {
  await check(`traffic?range=${range}`, data => data.size === size && data.step === step && Number.isInteger(data.start)
    && Array.isArray(data.logs) && Array.isArray(data.events) && Array.isArray(data.rows)
    && data.rows.every(({bucket}) => Number.isInteger(bucket) && bucket >= 0 && bucket < size));
}
