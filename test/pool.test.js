import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, fileStore } from '../src/index.js';
import { START, clock, fakeSdk, refusal, seconds, windows } from './helpers.js';

const H = 3600e3;
const info = (spec, extra) => windows(spec, extra).rate_limit_info;

function setup(t, { script = {}, tokens = ['main', 'second', 'third'], ...rest } = {}) {
  const now = clock();
  const { sdk, calls } = fakeSdk(script);
  const dir = mkdtempSync(join(tmpdir(), 'claude-subscription-pool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pool = createPool({ accounts: tokens, sdk, now, probeDir: join(dir, 'probe'), onError: (e) => { throw e; }, ...rest });
  const [main, second, third] = pool.accounts;
  return { pool, now, calls, dir, main, second, third };
}

test('runs take the first account; a refusal stops it until its reset, then runs go back to it', (t) => {
  const { pool, now, main, second } = setup(t);
  assert.equal(pool.pick('opus'), main);
  pool.record(main.id, refusal(START + 2 * H).messages[0].rate_limit_info);
  assert.equal(pool.limitedUntil(main.id, 'opus'), START + 2 * H);
  assert.equal(pool.pick('opus'), second);
  assert.equal(pool.freeAt('opus'), START, 'another one is free now');
  now.advance(2 * H + 1);
  assert.equal(pool.limitedUntil(main.id), null);
  assert.equal(pool.pick('opus'), main);
});

test('a weekly Opus limit stops only Opus runs; a run of unknown model counts it', (t) => {
  const { pool, main, second } = setup(t);
  pool.record(main.id, info({ five_hour: [0.2, START + H], seven_day_opus: [1, START + 72 * H, 'rejected'] }));
  assert.equal(pool.pick('claude-opus-5-5'), second);
  assert.equal(pool.pick('sonnet'), main);
  assert.equal(pool.pick(), second, 'defaultModel is null: every limit counts');
});

test('with every account stopped: the one that frees up first, and when', (t) => {
  const { pool, main, second, third } = setup(t);
  pool.markLimited(main.id, { until: START + 3 * H, kind: 'five_hour' });
  pool.markLimited(second.id, { until: new Date(START + H) });
  pool.markLimited(third.id, { until: new Date(START + 2 * H).toISOString() });
  assert.equal(pool.pick(), second);
  assert.equal(pool.freeAt(), START + H);
  assert.equal(pool.pick(null, { exclude: [second.id] }), third);
  assert.equal(pool.pick(null, { exclude: [main, second, third] }), null);
  assert.throws(() => pool.markLimited(main.id, {}), /needs `until`/);
  assert.throws(() => pool.markLimited('nope', { until: START + H }), /Unknown account/);
});

test('a reading that shows a window clear lifts its stop; a request that went through lifts a guessed one', (t) => {
  const { pool, main } = setup(t);
  pool.markLimited(main.id, { until: START + H, kind: 'five_hour' });
  pool.markLimited(main.id, { until: START + H });
  pool.record(main.id, { status: 'rejected', rateLimitType: 'seven_day', resetsAt: seconds(START + 5 * H) });
  pool.record(main.id, info({ five_hour: [0.3, START + H] }, { status: 'rejected' }));
  // The 5-hour window reads clear, but that request was refused: the guess and the weekly stop hold.
  assert.equal(pool.limitedUntil(main.id), START + 5 * H);
  pool.record(main.id, info({ five_hour: [0.3, START + H], seven_day: [0.5, START + 9 * H] }));
  assert.equal(pool.limitedUntil(main.id), null);
});

test('a request that went through lifts every stop that covers all models, not a per-model one', (t) => {
  const { pool, main } = setup(t);
  // Older Claude Code versions report one window per event.
  pool.record(main.id, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: seconds(START + H) });
  pool.record(main.id, { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: seconds(START + 70 * H) });
  pool.record(main.id, { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.4, resetsAt: seconds(START + 90 * H) });
  assert.equal(pool.limitedUntil(main.id, 'sonnet'), null, 'the 5-hour stop is gone');
  assert.equal(pool.limitedUntil(main.id, 'opus'), START + 70 * H, 'the weekly Opus stop holds');
  // On paid extra usage, a request going through says nothing about the plan's own windows.
  pool.record(main.id, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: seconds(START + H) });
  pool.record(main.id, { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.4, isUsingOverage: true });
  assert.equal(pool.limitedUntil(main.id, 'sonnet'), START + H);
});

test('extra usage: prefer an account with plan left, then one on extra usage, then wait', (t) => {
  const { pool, main, second } = setup(t, { tokens: ['main', 'second'] });
  pool.record(main.id, info({ five_hour: [1, START + H, 'rejected'] }, { isUsingOverage: true }));
  assert.equal(pool.pick(), second);
  assert.equal(pool.snapshot().accounts[0].state, 'extra_usage');
  pool.markLimited(second.id, { until: START + 2 * H });
  assert.equal(pool.pick(), main, 'extra usage before waiting');
  assert.equal(pool.freeAt(), START, 'an account on extra usage can run');
  pool.markLimited(main.id, { until: START + 3 * H });
  assert.equal(pool.pick(), second);
});

test('snapshot: every account\'s windows in order, percent, reset times, the one in use, a window that reset', (t) => {
  const { pool, now, main, second } = setup(t, { tokens: ['main', { token: 'second', label: 'Spare' }] });
  assert.deepEqual(pool.snapshot(), { checking: false, updatedAt: null, accounts: [
    { id: main.id, label: 'Subscription 1', kind: 'subscription', inUse: true, state: 'available', limitedUntil: null, readAt: null, error: null, windows: [] },
    { id: second.id, label: 'Spare', kind: 'subscription', inUse: false, state: 'available', limitedUntil: null, readAt: null, error: null, windows: [] }] });
  pool.record(main.id, info({ seven_day: [0.29, START + 50 * H], five_hour: [1, START + H, 'rejected'] }, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: seconds(START + H) }));
  now.advance(60e3);
  const snap = pool.snapshot();
  assert.equal(snap.updatedAt, new Date(START).toISOString());
  assert.deepEqual(snap.accounts.map((a) => [a.inUse, a.state, a.limitedUntil]), [[false, 'limited', new Date(START + H).toISOString()], [true, 'available', null]]);
  assert.deepEqual(snap.accounts[0].windows, [
    { id: 'five_hour', label: '5-hour', percent: 100, resetsAt: new Date(START + H).toISOString(), status: 'rejected', reset: false, readAt: new Date(START).toISOString() },
    { id: 'seven_day', label: 'Weekly', percent: 29, resetsAt: new Date(START + 50 * H).toISOString(), status: 'allowed', reset: false, readAt: new Date(START).toISOString() }]);
  now.advance(H);
  const [fiveHour] = pool.snapshot().accounts[0].windows;
  assert.deepEqual([fiveHour.percent, fiveHour.reset, fiveHour.status], [0, true, null], 'after its reset a window shows empty');
  assert.equal(pool.snapshot().accounts[0].state, 'available');
});

test('a new reading without a reset time keeps the old one only while it is ahead', (t) => {
  const { pool, now, main } = setup(t);
  pool.record(main.id, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: seconds(START + H) });
  pool.record(main.id, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5 });
  assert.equal(pool.snapshot().accounts[0].windows[0].resetsAt, new Date(START + H).toISOString());
  now.advance(2 * H);
  pool.record(main.id, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1 });
  assert.deepEqual([pool.snapshot().accounts[0].windows[0].percent, pool.snapshot().accounts[0].windows[0].resetsAt], [10, null]);
  assert.equal(pool.record('unknown', { status: 'allowed' }), false);
  assert.equal(pool.record(main.id, null), false);
});

test('a file store keeps readings and stops across restarts, never a credential; expired stops and removed accounts go', (t) => {
  const { dir } = setup(t);
  const file = join(dir, 'state', 'subs.json');
  const now = clock();
  const first = createPool({ accounts: ['sk-ant-oat01-main', 'sk-ant-oat01-second'], store: fileStore(file), now });
  const [main, second] = first.accounts;
  first.record(main.id, info({ five_hour: [0.42, START + H] }));
  first.markLimited(second.id, { until: START + 2 * H, kind: 'seven_day' });
  first.markLimited(main.id, { until: START + 60e3 });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /sk-ant/);

  now.advance(2 * 60e3);
  const again = createPool({ accounts: ['sk-ant-oat01-second', 'sk-ant-oat01-main'], store: fileStore(file), now });
  assert.equal(again.limitedUntil(second.id), START + 2 * H);
  assert.equal(again.pick(), again.accounts[1], 'main, now second in order, is free');
  assert.equal(again.snapshot().accounts[1].windows[0].percent, 42);

  again.record(second.id, info({ five_hour: [0.1, START + H] }));
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.accounts[main.id].stops), [], 'the expired stop is gone');
  const fewer = createPool({ accounts: ['sk-ant-oat01-second'], store: fileStore(file), now });
  fewer.record(second.id, info({ five_hour: [0.2, START + H] }));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).accounts), [second.id]);

  writeFileSync(file, '{not json');
  assert.deepEqual(createPool({ accounts: ['x'], store: fileStore(file) }).snapshot().accounts[0].windows, [], 'a damaged file starts over');
});

test('a store that fails does not stop the pool', (t) => {
  const failures = [];
  const pool = createPool({ accounts: ['a'], store: { load() { throw new Error('read failed'); }, save() { throw new Error('disk full'); } }, onError: (e) => failures.push(e.message) });
  pool.record(pool.accounts[0].id, info({ five_hour: [0.1, START + H] }));
  assert.deepEqual(failures, ['read failed', 'disk full']);
  assert.equal(pool.snapshot().accounts[0].windows.length, 1);
});

test('handleLimit: a refusal with a reset time needs no check', async (t) => {
  const { pool, calls, main, second } = setup(t);
  const decision = await pool.handleLimit(main.id, { model: 'opus', limit: { kind: 'five_hour', until: START + H } });
  assert.deepEqual(decision, { next: second, retryAt: START });
  assert.equal(calls.length, 0);
  assert.equal(pool.limitedUntil(main.id), START + H);
});

test('handleLimit without a reset time asks that plan: its windows decide how long it sits out', async (t) => {
  // The check shows the 5-hour window out: until that reset.
  const a = setup(t, { script: { main: () => refusal(START + 1.5 * H) } });
  await a.pool.handleLimit(a.main.id, { model: 'opus' });
  assert.deepEqual(a.calls.map((c) => [c.credential, c.probe, c.options.model]), [['main', true, 'haiku']]);
  assert.equal(a.pool.limitedUntil(a.main.id, 'opus'), START + 1.5 * H);

  // The check shows no limit: most likely a short slowdown, so 10 minutes.
  const b = setup(t, { script: { main: () => ({ messages: [windows({ five_hour: [0.3, START + 2.5 * H] })] }) } });
  await b.pool.handleLimit(b.main.id, { model: 'opus' });
  assert.equal(b.pool.limitedUntil(b.main.id), START + 10 * 60e3);

  // No answer: the soonest known reset, else an hour.
  const c = setup(t, { tokens: ['main'], script: { main: ({ probe }) => (probe ? { throws: new Error('offline') } : null) } });
  const decision = await c.pool.handleLimit(c.main.id, { model: 'opus' });
  assert.deepEqual(decision, { next: null, retryAt: START + H });
  const d = setup(t, { tokens: ['main'], script: { main: () => ({ throws: new Error('offline') }) } });
  d.pool.record(d.main.id, { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: seconds(START + 70 * H), unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: seconds(START + 4 * H), status: 'allowed_warning' } } });
  await d.pool.handleLimit(d.main.id, { model: 'sonnet' });
  assert.equal(d.pool.limitedUntil(d.main.id, 'sonnet'), START + 4 * H, 'the soonest known reset');

  // An API key has no plan windows: a short pause, no check.
  const e = setup(t, { tokens: [{ apiKey: 'key' }] });
  await e.pool.handleLimit(e.pool.accounts[0].id);
  assert.equal(e.calls.length, 0);
  assert.equal(e.pool.limitedUntil(e.pool.accounts[0].id), START + 10 * 60e3);
  await assert.rejects(e.pool.handleLimit('nope'), /Unknown account/);
});

test('account ids that are also names of object properties work like any other', (t) => {
  const { dir } = setup(t);
  const file = join(dir, 'odd-ids.json');
  const ids = ['constructor', '__proto__', 'toString'];
  const pool = createPool({ accounts: ids.map((id, i) => ({ token: `t${i}`, id })), store: fileStore(file), now: clock() });
  for (const id of ids) pool.record(id, info({ five_hour: [0.25, START + H] }));
  pool.markLimited('constructor', { until: START + H });
  assert.deepEqual(pool.snapshot().accounts.map((a) => [a.id, a.state, a.windows[0]?.percent]),
    [['constructor', 'limited', 25], ['__proto__', 'available', 25], ['toString', 'available', 25]]);
  assert.equal(pool.pick().id, '__proto__');
  const again = createPool({ accounts: ids.map((id, i) => ({ token: `t${i}`, id })), store: fileStore(file), now: clock() });
  assert.equal(again.limitedUntil('constructor'), START + H, 'and come back from the state file');
  assert.equal(again.snapshot().accounts[1].windows[0].percent, 25);
});

test('a loaded state leaves out readings the pool would not have written', () => {
  const id = createPool({ accounts: ['main'] }).accounts[0].id;
  const pool = createPool({ accounts: ['main'], now: clock(), store: { save() {}, load: () => ({ version: 1, accounts: { [id]: {
    windows: {
      five_hour: { utilization: 1.5, resetsAt: START + H, status: 'allowed', at: START },
      seven_day: { utilization: -0.1, resetsAt: START + H, status: 'allowed', at: START },
      seven_day_opus: { utilization: Infinity, resetsAt: START + H, status: 'allowed', at: START },
      seven_day_sonnet: { utilization: 0.4, resetsAt: 'soon', status: { x: 1 }, at: START },
    },
    stops: { five_hour: { until: Infinity, soft: false }, seven_day: { until: START + H, soft: 'yes' } },
  } } }) } });
  const [account] = pool.snapshot().accounts;
  assert.deepEqual(account.windows.map((w) => [w.id, w.percent, w.resetsAt, w.status]), [['seven_day_sonnet', 40, null, null]]);
  assert.equal(account.state, 'limited', 'the stop with a time is kept, as a hard stop');
  assert.equal(pool.limitedUntil(account.id), START + H);
});
