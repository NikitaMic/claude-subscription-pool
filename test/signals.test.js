import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readWindows, limitsReached, windowsClear, requestAllowed, detectLimit, detectAccountError,
  modelFamily, appliesTo, windowLabel, compareWindows,
} from '../src/index.js';
import { notice, text } from './helpers.js';

// The shape Claude Code sends for a subscription token.
const INFO = { status: 'allowed', resetsAt: 1794870600, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
  unifiedWindows: { five_hour: { utilization: 0.59, resetsAt: 1794870600, status: 'allowed' }, seven_day: { utilization: 0.19, resetsAt: 1795417200, status: 'allowed' } } };

test('readWindows: every window of unifiedWindows, in ms; else the one window an event names', () => {
  assert.deepEqual(readWindows(INFO), {
    five_hour: { utilization: 0.59, resetsAt: 1794870600000, status: 'allowed' },
    seven_day: { utilization: 0.19, resetsAt: 1795417200000, status: 'allowed' } });
  assert.deepEqual(readWindows({ status: 'rejected', rateLimitType: 'seven_day_opus', utilization: 1.4, resetsAt: 1795417200 }),
    { seven_day_opus: { utilization: 1, resetsAt: 1795417200000, status: 'rejected' } }, 'clamped to 1');
  assert.deepEqual(readWindows({ status: 'allowed', rateLimitType: 'five_hour' }), {}, 'no utilization, no reading');
  assert.deepEqual(readWindows({ unifiedWindows: { '../x': { utilization: 0.1 }, five_hour: { utilization: 'high' } } }), {});
  assert.deepEqual(readWindows({ rateLimitType: 'five_hour', utilization: 0.5, resetsAt: 1794870600000 }).five_hour.resetsAt, 1794870600000, 'ms stay ms');
  assert.deepEqual(readWindows(null), {});
});

test('limitsReached: a refusal, and windows out while the request went through; extra usage makes them soft', () => {
  assert.deepEqual(limitsReached({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1795000000 }), [{ kind: 'five_hour', until: 1795000000000, soft: false }]);
  assert.deepEqual(limitsReached({ status: 'rejected', resetsAt: 1795000000 }), [{ kind: '', until: 1795000000000, soft: false }], 'no window named');
  assert.deepEqual(limitsReached({ status: 'rejected' }), [], 'no reset time: nothing to time a stop by');
  assert.deepEqual(limitsReached({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: 1795000000 }), []);
  // A Haiku request goes through while the weekly Opus window is out; extra usage being off is no limit.
  const opusOut = { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1795000000, status: 'allowed' },
    seven_day_opus: { utilization: 1, resetsAt: 1795400000, status: 'rejected' }, overage: { utilization: 0, resetsAt: 1795400000, status: 'rejected' } } };
  assert.deepEqual(limitsReached(opusOut), [{ kind: 'seven_day_opus', until: 1795400000000, soft: false }]);
  assert.deepEqual(limitsReached({ ...opusOut, isUsingOverage: true }), [{ kind: 'seven_day_opus', until: 1795400000000, soft: true }], 'extra usage pays for it');
  assert.deepEqual(limitsReached(null), []);
});

test('windowsClear and requestAllowed: what a reading says is not reached', () => {
  assert.deepEqual(windowsClear(INFO), ['five_hour', 'seven_day']);
  assert.deepEqual(windowsClear({ status: 'allowed_warning', rateLimitType: 'seven_day' }), ['seven_day']);
  assert.deepEqual(windowsClear({ status: 'rejected', rateLimitType: 'five_hour' }), []);
  assert.deepEqual(windowsClear({ status: 'allowed', unifiedWindows: { five_hour: { status: 'rejected' } } }), []);
  assert.equal(requestAllowed(INFO), true);
  assert.equal(requestAllowed({ status: 'rejected' }), false);
});

test('detectLimit: a refused event (with its reset), Claude Code\'s notice and error result; not the model\'s own words', () => {
  assert.deepEqual(detectLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1795000000 } }), { kind: 'seven_day', until: 1795000000000 });
  assert.equal(detectLimit({ type: 'rate_limit_event', rate_limit_info: INFO }), null);
  assert.deepEqual(detectLimit(notice("You've hit your 5-hour limit", 'rate_limit')), { kind: '', until: null });
  assert.deepEqual(detectLimit(notice('Claude usage limit reached. Your limit will reset at 5pm.')), { kind: '', until: null }, 'an older notice without `error`');
  assert.equal(detectLimit(text("You've hit your limit on retries, so let me try another way.")), null, 'the model talking');
  assert.deepEqual(detectLimit({ type: 'result', subtype: 'success', is_error: true, result: "You've reached your weekly limit" }), { kind: '', until: null });
  assert.equal(detectLimit({ type: 'result', subtype: 'success', is_error: false, result: "You've reached your weekly limit" }), null);
  assert.equal(detectLimit(null), null);
});

test('detectAccountError: refused credentials', () => {
  assert.equal(detectAccountError(notice('Invalid API key', 'authentication_failed')), 'authentication_failed');
  assert.equal(detectAccountError(notice('…', 'account_on_hold')), 'account_on_hold');
  assert.equal(detectAccountError(notice('…', 'overloaded')), null);
  assert.equal(detectAccountError({ type: 'auth_status', isAuthenticating: false, output: [], error: 'token expired' }), 'authentication_failed');
});

test('model families: a weekly Opus or Sonnet limit stops only that family; an unknown model counts every limit', () => {
  assert.equal(modelFamily('claude-opus-5-5'), 'opus');
  assert.equal(modelFamily('sonnet'), 'sonnet');
  assert.equal(modelFamily('some-new-model'), null);
  assert.equal(modelFamily(undefined), null);
  assert.equal(appliesTo('five_hour', 'sonnet'), true);
  assert.equal(appliesTo('', 'sonnet'), true);
  assert.equal(appliesTo('seven_day_opus', 'claude-opus-5-5'), true);
  assert.equal(appliesTo('seven_day_opus', 'sonnet'), false);
  assert.equal(appliesTo('seven_day_sonnet', null), true);
  assert.equal(appliesTo('seven_day_overage_included', 'sonnet'), true, 'not a model family');
});

test('window labels and order', () => {
  assert.deepEqual(['seven_day_opus', 'overage', 'zeta', 'seven_day', 'five_hour'].sort(compareWindows), ['five_hour', 'seven_day', 'seven_day_opus', 'zeta', 'overage']);
  assert.equal(windowLabel('five_hour'), '5-hour');
  assert.equal(windowLabel('seven_day'), 'Weekly');
  assert.equal(windowLabel('seven_day_opus'), 'Weekly · Opus');
  assert.equal(windowLabel('seven_day_overage_included'), 'Weekly · Overage included');
  assert.equal(windowLabel('overage'), 'Extra usage');
  assert.equal(windowLabel('monthly_spend'), 'Monthly spend');
});
