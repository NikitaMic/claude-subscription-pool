import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { accountsFromEnv, normalizeAccounts, envFor } from '../src/index.js';

test('accountsFromEnv: tokens in order of their number, gaps and repeats allowed, labels, the API key as configured', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN_3: 'c', CLAUDE_CODE_OAUTH_TOKEN: ' a ', CLAUDE_CODE_OAUTH_TOKEN_10: 'd', CLAUDE_CODE_OAUTH_TOKEN_2: '',
    CLAUDE_CODE_OAUTH_TOKEN_3_LABEL: 'Work', ANTHROPIC_API_KEY: 'k', OTHER: 'x' };
  assert.deepEqual(accountsFromEnv(env), [{ token: 'a', label: 'Subscription 1' }, { token: 'c', label: 'Work' }, { token: 'd', label: 'Subscription 10' }]);
  assert.deepEqual(accountsFromEnv(env, { apiKey: 'last' }).at(-1), { apiKey: 'k', label: 'API key' });
  assert.deepEqual(accountsFromEnv({ ANTHROPIC_API_KEY: 'k' }), [{ apiKey: 'k', label: 'API key' }], 'the key only without tokens');
  assert.deepEqual(accountsFromEnv({ ANTHROPIC_API_KEY: 'k' }, { apiKey: 'never' }), []);
  assert.deepEqual(accountsFromEnv({}), []);
  assert.throws(() => accountsFromEnv({}, { apiKey: 'yes' }), /apiKey must be/);
});

test('normalizeAccounts: ids follow the credential, not the order; a repeated credential counts once', () => {
  const [a, b] = normalizeAccounts(['tok-a', { token: 'tok-b', label: 'Second' }]);
  const [b2, a2] = normalizeAccounts(['tok-b', 'tok-a', 'tok-a', '', null, { token: '  ' }]);
  assert.equal(a.id, a2.id); assert.equal(b.id, b2.id); assert.notEqual(a.id, b.id);
  assert.match(a.id, /^sub-[0-9a-f]{8}$/);
  assert.deepEqual([a.label, b.label, b2.label, a2.label], ['Subscription 1', 'Second', 'Subscription 1', 'Subscription 2']);
  assert.equal(normalizeAccounts(['tok-b', 'tok-a', 'tok-a']).length, 2);
  const [key] = normalizeAccounts([{ apiKey: 'sk-key', id: 'paid' }]);
  assert.deepEqual({ ...key }, { id: 'paid', label: 'API key', kind: 'apiKey' });
  assert.throws(() => normalizeAccounts([{ token: 'x', apiKey: 'y' }]), /not both/);
  assert.throws(() => normalizeAccounts([{ token: 'x', id: 'same' }, { token: 'y', id: 'same' }]), /Two accounts/);
  assert.throws(() => normalizeAccounts([{ token: 'x', id: 'has space' }]), /must be/);
  assert.throws(() => normalizeAccounts('x'), /array/);
  assert.equal(normalizeAccounts(normalizeAccounts(['tok-a']))[0].id, a.id, 'accounts can be passed again');
});

test('an account never prints its credential', () => {
  const [account] = normalizeAccounts([{ token: 'sk-ant-oat01-secret' }]);
  assert.equal(account.credentials.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-secret');
  assert.doesNotMatch(JSON.stringify(account), /secret/);
  assert.doesNotMatch(inspect(account), /secret/);
  assert.equal(Object.isFrozen(account), true);
});

test('envFor: the base environment without any credential, plus this account\'s one', () => {
  const [sub, key] = normalizeAccounts(['tok-a', { apiKey: 'sk-key' }]);
  const base = { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'other', ANTHROPIC_AUTH_TOKEN: 'gw', CLAUDE_CODE_OAUTH_TOKEN: 'tok-x',
    CLAUDE_CODE_OAUTH_TOKEN_2: 'tok-y', CLAUDE_CODE_OAUTH_TOKEN_2_LABEL: 'Y', UNSET: undefined };
  assert.deepEqual(envFor(sub, base), { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'tok-a' });
  assert.deepEqual(envFor(key, base), { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk-key' });
  assert.equal(envFor(sub).PATH, process.env.PATH, 'process.env by default');
  assert.throws(() => envFor({ id: 'x' }), /needs an account/);
});
