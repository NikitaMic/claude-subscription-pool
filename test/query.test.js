import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, UsageLimitError, NoAccountsError, DEFAULT_CONTINUE_PROMPT } from '../src/index.js';
import { START, clock, collect, event, fakeSdk, notice, refusal, seconds, text, windows } from './helpers.js';

const H = 3600e3;

function setup(script, { tokens = ['main', 'second'], ...rest } = {}) {
  const now = clock();
  const { sdk, calls } = fakeSdk(script);
  const pool = createPool({ accounts: tokens, sdk, now, probeDir: '/tmp/claude-subscription-pool-test-probe', ...rest });
  return { pool, now, calls, runs: () => calls.filter((c) => !c.probe) };
}
const texts = (messages) => messages.filter((m) => m.type === 'assistant').map((m) => m.message.content[0].text);

test('a limit mid-run moves the run to the next subscription, in the same session; the limit notice never shows', async () => {
  const { pool, runs } = setup({
    main: () => ({ messages: [text('Working on it.'), ...refusal(START + H).messages], refused: true }),
    second: () => ({ messages: [windows({ five_hour: [0.2, START + 4 * H] }), text('Finished.')] }),
  });
  const switches = [];
  const out = await collect(pool.query({ prompt: 'long task', options: { model: 'opus', cwd: '/work' }, onSwitch: (e) => switches.push(e) }));
  assert.deepEqual(texts(out), ['Working on it.', 'Finished.']);
  assert.equal(out.filter((m) => m.type === 'result').length, 1);
  assert.equal(out.at(-1).result, 'Done.');
  assert.deepEqual(runs().map((c) => [c.credential, c.prompt, c.options.resume, c.options.model, c.options.cwd]), [
    ['main', 'long task', undefined, 'opus', '/work'],
    ['second', DEFAULT_CONTINUE_PROMPT, 'session-1', 'opus', '/work']]);
  assert.deepEqual(switches.map((s) => [s.from.label, s.to.label, s.reason, s.limit, s.sessionId]),
    [['Subscription 1', 'Subscription 2', 'limit', { kind: 'five_hour', until: START + H }, 'session-1']]);
  assert.equal(pool.pick('opus').label, 'Subscription 2', 'later runs keep to the second until the reset');
});

test('with every subscription at its limit: UsageLimitError, with when the first one frees up', async () => {
  const { pool, runs } = setup({ main: () => refusal(START + 2 * H), second: () => refusal(START + H) });
  const seen = [];
  await assert.rejects(async () => { for await (const m of pool.query({ prompt: 'task' })) seen.push(m); }, (error) => {
    assert.ok(error instanceof UsageLimitError);
    assert.deepEqual([error.code, error.reason, error.accountId, error.retryAt, error.sessionId], ['USAGE_LIMIT', 'limit', pool.accounts[1].id, START + H, 'session-1']);
    assert.match(error.message, /frees up at 2026-12-04T13:00:00.000Z/);
    return true;
  });
  assert.deepEqual(runs().map((c) => c.credential), ['main', 'second']);
  assert.equal(texts(seen).length, 0, 'no limit notices');
  assert.equal(seen.filter((m) => m.type === 'result').length, 0);
  // With both still out, the next query tries the one that frees up first (its stop may be stale) and is refused again.
  await assert.rejects(collect(pool.query({ prompt: 'again' })), UsageLimitError);
  assert.deepEqual(runs().map((c) => c.credential), ['main', 'second', 'second']);
});

test('a run without a session to resume starts over on the next subscription; streamed input cannot', async () => {
  const { pool, runs } = setup({ main: () => refusal(START + H), second: () => ({ messages: [text('OK')] }) });
  await collect(pool.query({ prompt: 'one-off', options: { persistSession: false } }));
  assert.deepEqual(runs().map((c) => [c.credential, c.prompt, c.options.resume]), [['main', 'one-off', undefined], ['second', 'one-off', undefined]]);

  const b = setup({ main: () => refusal(START + H), second: () => ({}) });
  async function* input() { yield { type: 'user', message: { role: 'user', content: 'hi' } }; }
  await assert.rejects(collect(b.pool.query({ prompt: input(), options: { persistSession: false } })), (error) => {
    assert.ok(error instanceof UsageLimitError);
    assert.match(error.message, /can't move to another one: streamed input/, 'not "every account is at a limit": one is free');
    assert.equal(error.retryAt, START, 'another account can take a new run now');
    return true;
  });
});

test('a run stopped while the pool checks the plan that refused it is not moved on', async () => {
  const controller = new AbortController();
  const switches = [];
  const { pool, runs } = setup({
    // The refusal has no reset time, so the pool checks that plan; the caller stops the run meanwhile.
    main: ({ probe }) => (probe ? (controller.abort(), {}) : { refused: true }),
    second: () => ({}),
  });
  const out = await collect(pool.query({ prompt: 'p', options: { abortController: controller }, onSwitch: (e) => switches.push(e) }));
  assert.deepEqual(runs().map((c) => c.credential), ['main']);
  assert.deepEqual(switches, []);
  assert.equal(out.at(-1).is_error, true, 'the run ends with its own result');
});

test('continuing a session drops the options that would start or fork another one', async () => {
  const { pool, runs } = setup({ main: () => refusal(START + H), second: () => ({}) });
  await collect(pool.query({ prompt: 'p', continuePrompt: 'go on', options: { resume: 'old', forkSession: true, sessionId: 'x', resumeSessionAt: 'm1', maxTurns: 5 } }));
  const next = runs()[1];
  assert.equal(next.prompt, 'go on');
  assert.deepEqual(next.options.resume, 'old');
  assert.deepEqual(['forkSession', 'sessionId', 'resumeSessionAt', 'continue'].filter((k) => k in next.options), []);
  assert.equal(next.options.maxTurns, 5);
});

test('each run sees one credential: the base env without the others', async () => {
  const { pool, runs } = setup({}, { tokens: ['main'] });
  await collect(pool.query({ prompt: 'p', options: { env: { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN_2: 'other' } } }));
  assert.deepEqual(runs()[0].options.env, { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'main' });
});

test('a stopped run is not moved on', async () => {
  const controller = new AbortController();
  const { pool, runs } = setup({ main: () => ({ messages: [() => controller.abort(), ...refusal(START + H).messages], refused: true }) });
  await assert.rejects(collect(pool.query({ prompt: 'p', options: { abortController: controller } })), /aborted/);
  assert.deepEqual(runs().map((c) => c.credential), ['main']);
});

test('a refused credential moves the run on and sits out; the usage view says why', async () => {
  const { pool, runs } = setup({ main: () => ({ accountError: 'authentication_failed' }), second: () => ({ messages: [text('Done')] }) });
  const out = await collect(pool.query({ prompt: 'p' }));
  assert.deepEqual(texts(out), ['Done']);
  assert.deepEqual(runs().map((c) => c.credential), ['main', 'second']);
  const [main] = pool.snapshot().accounts;
  assert.deepEqual([main.state, main.error.code], ['limited', 'account']);
  assert.equal(pool.pick().label, 'Subscription 2');
  // A request that goes through on it again clears that.
  pool.record(main.id, windows({ five_hour: [0.1, START + H] }).rate_limit_info);
  assert.equal(pool.snapshot().accounts[0].error, null);
  assert.equal(pool.pick().label, 'Subscription 1');
});

test('a limit the run got past (a fallback model) is passed on as it came, and moves nothing', async () => {
  const { pool, runs } = setup({ main: () => ({ messages: [
    event({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: seconds(START + 70 * H) }),
    notice('Opus limit reached, now using Sonnet', 'rate_limit'),
    text('Answer from Sonnet.')] }) });
  const out = await collect(pool.query({ prompt: 'p', model: 'opus' }));
  assert.deepEqual(out.map((m) => m.type), ['system', 'rate_limit_event', 'assistant', 'assistant', 'result']);
  assert.deepEqual(runs().map((c) => c.credential), ['main']);
  assert.equal(pool.pick('opus').label, 'Subscription 2', 'the next Opus run avoids it');
  assert.equal(pool.pick('sonnet').label, 'Subscription 1');
});

test('the model writing about limits is not a limit; other errors pass through', async () => {
  const { pool, runs } = setup({ main: () => ({ messages: [text("You've hit your limit of three tries; here's another way.")] }) });
  assert.equal(texts(await collect(pool.query({ prompt: 'p' }))).length, 1);
  assert.equal(runs().length, 1);

  const b = setup({ main: () => ({ messages: [text('partial')], throws: new Error('spawn failed') }) });
  await assert.rejects(collect(b.pool.query({ prompt: 'p' })), /spawn failed/);
  assert.equal(b.runs().length, 1);

  const c = setup({ main: () => ({ messages: [event({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: seconds(START + H) })], throws: new Error('process exited') }), second: () => ({}) });
  await collect(c.pool.query({ prompt: 'p' }));
  assert.deepEqual(c.runs().map((r) => r.credential), ['main', 'second'], 'a crash after a refusal counts as the limit');
});

test('a limit without a reset time checks that plan before moving on', async () => {
  // The run's refusal is only Claude Code's notice and error result, without a rate-limit event.
  const { pool, calls } = setup({ main: ({ probe }) => (probe ? refusal(START + 3 * H) : { refused: true }), second: () => ({}) });
  await collect(pool.query({ prompt: 'p' }));
  assert.deepEqual(calls.map((c) => [c.credential, c.probe]), [['main', false], ['main', true], ['second', false]]);
  assert.equal(pool.limitedUntil(pool.accounts[0].id), START + 3 * H);
});

test('no accounts, no run', async () => {
  const pool = createPool({ accounts: [], sdk: fakeSdk().sdk });
  await assert.rejects(collect(pool.query({ prompt: 'p' })), NoAccountsError);
});

test('breaking out of the loop closes the run', async () => {
  const { pool } = setup({ main: () => ({ messages: [text('a'), text('b')] }) });
  for await (const m of pool.query({ prompt: 'p' })) if (m.type === 'assistant') break;
  assert.equal(pool.pick().label, 'Subscription 1');
});
