// Not run: `npm run typecheck` checks that the declarations fit how the library is used.
import { createServer } from 'node:http';
import {
  accountsFromEnv, createPool, fileStore, usageHandler, UsageLimitError, envFor,
  type Account, type Pool, type UsageSnapshot, type Decision,
} from '../src/index.js';
import type { ClaudeUsageElement } from '../src/element.js';

export async function usage(): Promise<void> {
  const pool: Pool = createPool({
    accounts: [...accountsFromEnv(process.env, { apiKey: 'last' }), 'sk-ant-oat01-x', { token: 't', label: 'Work' }, { apiKey: 'k', id: 'paid' }],
    store: fileStore('./data/claude-subs.json'),
    defaultModel: 'opus',
    sdk: () => import('@anthropic-ai/claude-agent-sdk'),
  });

  try {
    for await (const message of pool.query({ prompt: 'Hello', options: { model: 'sonnet', cwd: '/tmp' }, onSwitch: ({ from, to }) => console.log(from.label, to.label) })) {
      if (message.type === 'result') console.log(message.subtype);
    }
  } catch (error) {
    if (error instanceof UsageLimitError && error.retryAt) setTimeout(() => {}, error.retryAt - Date.now());
  }

  const account: Account | null = pool.pick('opus', { exclude: [pool.accounts[0]] });
  if (account) {
    const env: Record<string, string> = envFor(account);
    const run = pool.track(account, { model: 'opus' });
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    for await (const message of query({ prompt: 'x', options: { env } })) run.observe(message);
    if (run.limit) {
      const decision: Decision = await pool.handleLimit(account, { model: 'opus', limit: run.limit });
      console.log(decision.next?.id, decision.retryAt);
    }
  }

  const snapshot: UsageSnapshot = await pool.refresh({ force: true });
  for (const a of snapshot.accounts) for (const w of a.windows) console.log(a.label, w.label, w.percent, w.resetsAt);
  pool.markLimited('sub-1234abcd', { until: new Date(), kind: 'seven_day_opus' });
  const off: () => void = pool.subscribe((s) => console.log(s.checking));
  off();
  createServer(usageHandler(pool, { refresh: true }));
  await pool.close();

  const element = document.querySelector('claude-usage') as ClaudeUsageElement;
  element.data = snapshot;
  element.addEventListener('claude-usage-change', (event) => console.log(event.detail?.accounts.length));
}
