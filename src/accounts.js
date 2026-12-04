// Accounts: Claude subscriptions (OAuth tokens from `claude setup-token`) and, optionally, API keys.
import { createHash } from 'node:crypto';

const TOKEN_VAR = /^CLAUDE_CODE_OAUTH_TOKEN(?:_(\d+))?$/;
const ID = /^[\w.-]{1,64}$/;
// Every variable through which Claude Code could pick up a credential. Claude Code ranks an API key
// above a subscription token, so a run must see exactly one, and the other tokens stay out of its
// environment. (Not out of its reach: the agent runs as the same OS user, and can read what that user can.)
const CREDENTIAL_VAR = /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$|^CLAUDE_CODE_OAUTH_/;

const fingerprint = (secret) => createHash('sha256').update(secret).digest('hex').slice(0, 8);
const text = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Account configs from environment variables: CLAUDE_CODE_OAUTH_TOKEN, then CLAUDE_CODE_OAUTH_TOKEN_2,
 * _3 … in order of their number (gaps are fine). CLAUDE_CODE_OAUTH_TOKEN_<n>_LABEL names one.
 * ANTHROPIC_API_KEY is added when no token is set (`apiKey: 'fallback'`), always as the last resort
 * (`'last'`), or never (`'never'`).
 */
export function accountsFromEnv(env = process.env, { apiKey = 'fallback' } = {}) {
  if (!['fallback', 'last', 'never'].includes(apiKey)) throw new TypeError(`apiKey must be 'fallback', 'last' or 'never', not ${JSON.stringify(apiKey)}`);
  const found = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    const match = TOKEN_VAR.exec(name);
    if (!match || !text(value)) continue;
    const n = match[1] ? Number(match[1]) : 1;
    found.push({ n, name, token: text(value), label: text(env[`${name}_LABEL`]) || `Subscription ${n}` });
  }
  found.sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
  /** @type {Array<{ token?: string, apiKey?: string, label: string }>} */
  const list = found.map(({ token, label }) => ({ token, label }));
  const key = text(env?.ANTHROPIC_API_KEY);
  if (key && (apiKey === 'last' || (apiKey === 'fallback' && !list.length))) list.push({ apiKey: key, label: 'API key' });
  return list;
}

/**
 * Accounts from configs: a token string, `{ token, id?, label? }` or `{ apiKey, id?, label? }`.
 * Empty entries are skipped and a repeated credential counts once. Without an id, an account's id is a
 * fingerprint of its credential, so its readings stay with it when the order changes. The credential is
 * kept out of enumeration, so logging or serializing an account doesn't print it.
 */
export function normalizeAccounts(configs) {
  if (!Array.isArray(configs)) throw new TypeError('accounts must be an array');
  const secrets = new Set(), ids = new Set(), out = [];
  let subscriptions = 0;
  for (const item of configs) {
    const config = typeof item === 'string' ? { token: item } : (item ?? {});
    const token = text(config.token) || text(config.credentials?.CLAUDE_CODE_OAUTH_TOKEN);
    const apiKey = text(config.apiKey) || text(config.credentials?.ANTHROPIC_API_KEY);
    if (token && apiKey) throw new TypeError('An account takes `token` or `apiKey`, not both.');
    const secret = token || apiKey;
    if (!secret || secrets.has(secret)) continue;
    secrets.add(secret);
    const kind = token ? 'subscription' : 'apiKey';
    if (token) subscriptions++;
    const id = config.id ?? `${token ? 'sub' : 'key'}-${fingerprint(secret)}`;
    if (typeof id !== 'string' || !ID.test(id)) throw new TypeError(`Account id ${JSON.stringify(id)} must be 1-64 letters, digits, '_', '.' or '-'.`);
    if (ids.has(id)) throw new TypeError(`Two accounts have the id ${JSON.stringify(id)}.`);
    ids.add(id);
    const label = text(config.label) || (token ? `Subscription ${subscriptions}` : 'API key');
    const account = { id, label, kind };
    Object.defineProperty(account, 'credentials', {
      value: Object.freeze(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : { ANTHROPIC_API_KEY: apiKey }),
      enumerable: false,
    });
    out.push(Object.freeze(account));
  }
  return out;
}

/**
 * The environment for a Claude Code process on this account: `base` (process.env by default) without
 * any credential variable, plus this account's one credential. The SDK's `env` option replaces the
 * whole environment, so pass the result as it is.
 */
export function envFor(account, base = process.env) {
  if (!account?.credentials) throw new TypeError('envFor needs an account from a pool or normalizeAccounts().');
  const env = {};
  for (const [name, value] of Object.entries(base ?? {})) if (value !== undefined && !CREDENTIAL_VAR.test(name)) env[name] = value;
  return Object.assign(env, account.credentials);
}
