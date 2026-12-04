import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createPool, fileStore } from '../src/index.js';

const run = promisify(execFile);
const cli = new URL('../src/cli.js', import.meta.url).pathname;
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE_CODE_OAUTH_|ANTHROPIC_)/.test(k)));

test('the CLI shows what a state file knows, by the tokens in an env file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-subscription-pool-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env'), state = join(dir, 'state.json');
  writeFileSync(envFile, 'CLAUDE_CODE_OAUTH_TOKEN=tok-a\nCLAUDE_CODE_OAUTH_TOKEN_2=tok-b\nCLAUDE_CODE_OAUTH_TOKEN_2_LABEL=Spare\n');
  const later = Date.now() + 3 * 3600e3;
  const pool = createPool({ accounts: ['tok-a', 'tok-b'], store: fileStore(state) });
  pool.record(pool.accounts[0].id, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(later / 1000), unifiedWindows: {
    five_hour: { utilization: 1, resetsAt: Math.floor(later / 1000), status: 'rejected' }, seven_day: { utilization: 0.31, resetsAt: Math.floor(later / 1000) + 86400 * 3, status: 'allowed' } } });

  const { stdout } = await run('node', [cli, '--env-file', envFile, '--state', state, '--no-check'], { env: { ...clean, NO_COLOR: '1' } });
  const lines = stdout.split('\n');
  assert.match(lines[0], /^Subscription 1 {2}limited until /);
  assert.match(lines[1], /^ {2}5-hour {4}█{20} {2}100% {2}limit reached · resets /);
  assert.match(lines[2], /^ {2}Weekly {4}█{6}░{14} {3}31% {2}resets /);
  assert.match(stdout, /\nSpare {2}in use\n {2}no reading yet/);

  const json = JSON.parse((await run('node', [cli, '--env-file', envFile, '--state', state, '--no-check', '--json'], { env: clean })).stdout);
  assert.deepEqual(json.accounts.map((a) => a.label), ['Subscription 1', 'Spare']);
});

test('the CLI leaves out a reading a damaged state file holds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-subscription-pool-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json');
  const id = createPool({ accounts: ['tok-a'] }).accounts[0].id;
  writeFileSync(state, JSON.stringify({ version: 1, accounts: { [id]: { stops: {}, windows: {
    five_hour: { utilization: 1.5, resetsAt: Date.now() + 3600e3, status: 'allowed', at: Date.now() } } } } }));
  const { stdout } = await run('node', [cli, '--state', state, '--no-check'], { env: { ...clean, CLAUDE_CODE_OAUTH_TOKEN: 'tok-a', NO_COLOR: '1' } });
  assert.match(stdout, /^Subscription 1 {2}in use\n {2}no reading yet/);
});

test('the CLI without tokens says how to get one', async () => {
  await assert.rejects(run('node', [cli, '--no-check'], { env: clean }), (error) => /claude setup-token/.test(error.stderr) && error.code === 1);
  assert.match((await run('node', [cli, '--help'], { env: clean })).stdout, /Usage: claude-subscription-pool/);
});
