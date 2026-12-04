import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool } from '../src/index.js';
import { START, clock, fakeSdk, notice, refusal, windows } from './helpers.js';

const H = 3600e3;
// Answers only when its run is stopped, like a request that never comes back.
const hang = ({ options }) => new Promise((resolve) => {
  const { signal } = options.abortController;
  if (signal.aborted) resolve({ throws: new Error('aborted') });
  signal.addEventListener('abort', () => resolve({ throws: new Error('aborted') }));
});

function setup(t, script, { tokens = ['main', 'second'], ...rest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-subscription-pool-refresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = clock();
  const { sdk, calls } = fakeSdk(script);
  const probeDir = join(dir, 'probe');
  const pool = createPool({ accounts: tokens, sdk, now, probeDir, probeEnv: { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN_9: 'stray', CLAUDE_CONFIG_DIR: '/elsewhere' }, ...rest });
  return { pool, now, calls, probeDir };
}

test('a usage check sends one tiny Haiku request per subscription, with only its own token', async (t) => {
  const { pool, calls, probeDir } = setup(t, {
    main: () => refusal(START + H),
    second: () => ({ messages: [windows({ five_hour: [0.2, START + 2 * H], seven_day: [0.47, START + 90 * H] })] }),
  });
  const snap = await pool.refresh();
  assert.equal(calls.length, 2);
  for (const { options, prompt } of calls) {
    assert.equal(prompt, 'Reply with OK.');
    assert.deepEqual([options.model, options.tools, options.maxTurns, options.persistSession, options.settingSources, options.cwd],
      ['haiku', [], 1, false, [], probeDir]);
    assert.deepEqual(Object.keys(options.env).sort(), ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'PATH']);
    assert.equal(options.env.CLAUDE_CONFIG_DIR, probeDir);
  }
  assert.deepEqual(calls.map((c) => c.options.env.CLAUDE_CODE_OAUTH_TOKEN).sort(), ['main', 'second']);
  assert.equal(statSync(probeDir).mode & 0o777, 0o700);
  assert.deepEqual(snap.accounts.map((a) => [a.state, a.inUse, a.windows.map((w) => [w.id, w.percent])]), [
    ['limited', false, [['five_hour', 100]]],
    ['available', true, [['five_hour', 20], ['seven_day', 47]]]]);
});

test('checks run one at a time and at most every 30 seconds, unless forced', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { pool, now, calls } = setup(t, { main: async () => { await gate; return { messages: [windows({ five_hour: [0.1, START + H] })] }; } }, { tokens: ['main'] });
  const running = pool.refresh();
  assert.equal(pool.checking, true);
  assert.equal(pool.snapshot().checking, true);
  assert.equal(pool.refresh({ force: true }), running, 'joins the running check');
  release();
  assert.equal((await running).checking, false);
  assert.equal(calls.length, 1);
  await pool.refresh();
  assert.equal(calls.length, 1, 'within 30 s');
  await pool.refresh({ force: true });
  assert.equal(calls.length, 2);
  now.advance(31e3);
  await pool.refresh();
  assert.equal(calls.length, 3);
});

test('a failed check shows fixed words, never what the SDK said', async (t) => {
  const { pool } = setup(t, {
    main: () => ({ throws: new Error('401 {"authorization":"Bearer sk-ant-oat01-secret"}') }),
    second: () => ({}),
  });
  const snap = await pool.refresh();
  assert.deepEqual(snap.accounts.map((a) => a.error?.code), ['failed', 'no_data']);
  assert.doesNotMatch(JSON.stringify(snap), /secret|Bearer/);
  assert.match(snap.accounts[1].error.message, /no usage data/);
});

test('a refused token shows as such, and runs go around it', async (t) => {
  const { pool } = setup(t, { main: () => ({ messages: [notice('Invalid API key', 'authentication_failed')] }), second: () => ({ messages: [windows({ five_hour: [0.5, START + H] })] }) });
  const snap = await pool.refresh();
  assert.equal(snap.accounts[0].error.code, 'account');
  assert.equal(snap.accounts[0].state, 'limited');
  assert.equal(pool.pick().label, 'Subscription 2');
});

test('a check that hangs times out', async (t) => {
  const { pool } = setup(t, { main: hang }, { tokens: ['main'], probeTimeoutMs: 20 });
  const snap = await pool.refresh();
  assert.equal(snap.accounts[0].error.code, 'timeout');
});

test('close() ends a running check', async (t) => {
  const { pool } = setup(t, { main: hang }, { tokens: ['main'] });
  const running = pool.refresh();
  await pool.close();
  const snap = await running;
  assert.equal(snap.accounts[0].error, null, 'not shown as a failure');
  assert.equal(pool.checking, false);
  assert.equal((await pool.refresh({ force: true })).checking, false, 'no checks after close');
});

test('an API key has no plan windows: nothing to check', async (t) => {
  const { pool, calls } = setup(t, {}, { tokens: [{ apiKey: 'key' }] });
  const snap = await pool.refresh({ force: true });
  assert.equal(calls.length, 0);
  assert.deepEqual(snap.accounts.map((a) => [a.kind, a.label, a.windows]), [['apiKey', 'API key', []]]);
});

test('subscribers hear about changes, once per tick', async (t) => {
  const { pool } = setup(t, { main: () => ({ messages: [windows({ five_hour: [0.3, START + H] })] }) }, { tokens: ['main'] });
  const heard = [];
  const off = pool.subscribe((snap) => heard.push([snap.checking, snap.accounts[0].windows.length]));
  await pool.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(heard[0], [true, 0]);
  assert.deepEqual(heard.at(-1), [false, 1]);
  const before = heard.length;
  pool.markLimited(pool.accounts[0].id, { until: START + H });
  pool.markLimited(pool.accounts[0].id, { until: START + 2 * H });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(heard.length, before + 1, 'two changes in one tick: one call');
  off();
  pool.markLimited(pool.accounts[0].id, { until: START + 3 * H });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(heard.length, before + 1, 'none after unsubscribing');
  assert.throws(() => pool.subscribe('x'), /needs a function/);
});

test('an `sdk` that is not the SDK: a clear message', async () => {
  const pool = createPool({ accounts: ['main'], sdk: async () => ({}) });
  await assert.rejects(pool.query({ prompt: 'p' }).next(), /must be the Claude Agent SDK module/);
});

test('a usage check without a working SDK fails as a whole, with the reason', async () => {
  const reported = [];
  const pool = createPool({ accounts: ['main'], sdk: async () => ({}), onError: (e) => reported.push(e.message) });
  await assert.rejects(pool.refresh(), /must be the Claude Agent SDK module/);
  assert.equal(reported.length, 1);
  assert.equal(pool.checking, false);
});
