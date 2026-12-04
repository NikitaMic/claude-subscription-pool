#!/usr/bin/env node
// claude-subscription-pool: the usage of every Claude subscription in the environment, in the terminal.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { accountsFromEnv, createPool, fileStore } from './index.js';

const HELP = `claude-subscription-pool: the usage of every Claude subscription

Usage: claude-subscription-pool [options]

Reads CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN_2, _3 … (labels from _<n>_LABEL) and asks
each subscription for its current usage with one tiny Haiku request.

Options:
  --env-file <path>  load variables from a .env file first (repeatable)
  --state <path>     a pool's state file: show its readings and limit stops, and keep the new ones
                     (while that pool runs, add --no-check: the file is then only read)
  --no-check         show what is known without asking Claude (useful with --state)
  --model <name>     the model "in use" and limits are judged for (default: any)
  --json             print the snapshot as JSON
  -h, --help         show this help
  -v, --version      print the version`;

const fail = (message) => { console.error(`claude-subscription-pool: ${message}`); process.exit(1); };

let args;
try {
  args = parseArgs({ options: {
    'env-file': { type: 'string', multiple: true }, state: { type: 'string' }, 'no-check': { type: 'boolean' },
    model: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } }).values;
} catch (error) { fail(`${error.message}\n\n${HELP}`); }

if (args.help) { console.log(HELP); process.exit(0); }
if (args.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); process.exit(0); }
for (const file of args['env-file'] ?? []) {
  try { process.loadEnvFile(file); } catch (error) { fail(`cannot read ${file}: ${error.code === 'ENOENT' ? 'no such file' : error.message}`); }
}

const accounts = accountsFromEnv(process.env, { apiKey: 'never' });
if (!accounts.length) fail('no CLAUDE_CODE_OAUTH_TOKEN is set. Make one with `claude setup-token`, or pass --env-file.');
const pool = createPool({ accounts, store: args.state ? fileStore(args.state) : null, defaultModel: args.model ?? null });

let snapshot;
try {
  snapshot = args['no-check'] ? pool.snapshot() : await pool.refresh({ force: true });
} catch (error) { fail(error.message); }

if (args.json) {
  console.log(JSON.stringify(snapshot, null, 2));
  process.exit(0);
}

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => paint('2', s), bold = (s) => paint('1', s);
const tone = (percent) => (percent >= 80 ? '31' : percent >= 50 ? '33' : '32');
const at = (iso) => {
  const time = new Date(iso);
  return time.toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', ...(time.getTime() - Date.now() > 864e5 ? { weekday: 'short' } : {}) });
};
const width = Math.max(8, ...snapshot.accounts.flatMap((a) => a.windows.map((w) => w.label.length)));

const lines = [];
for (const account of snapshot.accounts) {
  const notes = [];
  if (account.inUse) notes.push(paint('32', 'in use'));
  if (account.state === 'limited') notes.push(paint('31', account.limitedUntil ? `limited until ${at(account.limitedUntil)}` : 'limited'));
  if (account.state === 'extra_usage') notes.push(paint('33', 'on extra usage'));
  lines.push(`${bold(account.label)}  ${notes.join(dim(' · '))}`.trimEnd());
  for (const w of account.windows) {
    const filled = Math.round(w.percent / 5);
    const bar = paint(tone(w.percent), '█'.repeat(filled)) + dim('░'.repeat(20 - filled));
    const reset = !w.resetsAt ? '' : w.reset ? `reset at ${at(w.resetsAt)}` : `${w.status === 'rejected' ? 'limit reached · resets' : 'resets'} ${at(w.resetsAt)}`;
    lines.push(`  ${w.label.padEnd(width)}  ${bar}  ${paint(tone(w.percent), `${w.percent}%`.padStart(4))}  ${dim(reset)}`);
  }
  if (!account.windows.length && !account.error) lines.push(dim('  no reading yet'));
  if (account.error) lines.push(`  ${paint('31', account.error.message)}`);
  lines.push('');
}
console.log(lines.join('\n').trimEnd());
