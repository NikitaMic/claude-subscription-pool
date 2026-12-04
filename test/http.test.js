import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createPool, usageHandler } from '../src/index.js';
import { START, clock, fakeSdk, windows } from './helpers.js';

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('GET answers with the snapshot; POST starts a check and answers at once', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { sdk } = fakeSdk({ main: async () => { await gate; return { messages: [windows({ five_hour: [0.59, START + 3600e3] })] }; } });
  const pool = createPool({ accounts: ['main'], sdk, now: clock(), probeDir: '/tmp/claude-subscription-pool-test-probe' });
  const base = await serve(t, usageHandler(pool));

  const first = await fetch(base);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await first.json()).accounts.map((a) => a.windows), [[]]);

  const started = await fetch(base, { method: 'POST' });
  assert.equal(started.status, 202);
  assert.equal((await started.json()).checking, true);
  release();
  let body;
  for (let i = 0; i < 50; i++) {
    body = await (await fetch(base)).json();
    if (!body.checking) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(body.accounts[0].windows.map((w) => [w.label, w.percent]), [['5-hour', 59]]);
  assert.equal((await fetch(base, { method: 'HEAD' })).status, 200);
  const wrong = await fetch(base, { method: 'DELETE' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET, HEAD, POST');
});

test('read-only when refresh is off', async (t) => {
  const pool = createPool({ accounts: ['main'], sdk: fakeSdk().sdk });
  const base = await serve(t, usageHandler(pool, { refresh: false }));
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  assert.throws(() => usageHandler({}), /needs a pool/);
});
