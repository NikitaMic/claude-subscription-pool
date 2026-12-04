// The usage view, served locally: node examples/demo.js, then open http://localhost:4319
// Simulated subscriptions by default; --env-file <path> uses the real tokens in that file.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { accountsFromEnv, createPool, usageHandler } from '../src/index.js';

const { values: args } = parseArgs({ options: { 'env-file': { type: 'string' }, port: { type: 'string', default: '4319' } } });
const element = readFileSync(new URL('../src/element.js', import.meta.url));

function simulated() {
  const H = 3600e3, s = (ms) => Math.floor((Date.now() + ms) / 1000);
  const plans = {
    'demo-main': () => ({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: s(1.6 * H), unifiedWindows: {
      five_hour: { utilization: 1, resetsAt: s(1.6 * H), status: 'rejected' }, seven_day: { utilization: 0.71, resetsAt: s(52 * H), status: 'allowed' } } }),
    'demo-work': () => ({ status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3 + Math.random() * 0.1, resetsAt: s(3.2 * H), status: 'allowed' },
      seven_day: { utilization: 0.12, resetsAt: s(130 * H), status: 'allowed' },
      seven_day_opus: { utilization: 0.18, resetsAt: s(130 * H), status: 'allowed' } } }),
    'demo-spare': () => ({ status: 'allowed_warning', unifiedWindows: {
      five_hour: { utilization: 0.64, resetsAt: s(0.8 * H), status: 'allowed' }, seven_day: { utilization: 0.88, resetsAt: s(20 * H), status: 'allowed_warning' } } }),
  };
  const sdk = { query: ({ options }) => (async function* () {
    await new Promise((resolve) => setTimeout(resolve, 900));
    yield { type: 'rate_limit_event', rate_limit_info: plans[options.env.CLAUDE_CODE_OAUTH_TOKEN]() };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' };
  })() };
  const pool = createPool({ sdk, accounts: [{ token: 'demo-main', label: 'Personal Max' }, { token: 'demo-work', label: 'Work Max' }, { token: 'demo-spare', label: 'Spare Pro' }] });
  pool.refresh();
  return pool;
}

let pool;
if (args['env-file']) {
  process.loadEnvFile(args['env-file']);
  pool = createPool({ accounts: accountsFromEnv(process.env, { apiKey: 'never' }) });
} else pool = simulated();
const usage = usageHandler(pool);

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>claude-subscription-pool · usage view</title>
<script type="module" src="/claude-usage.js"></script>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #eceae4; color: #1d1d1b; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 14px 28px; background: #fbfaf7; border-bottom: 1px solid #dedbd2; }
  header strong { font-size: 15px; }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 380px)); gap: 28px; padding: 32px 28px; justify-content: center; }
  .panel { padding: 22px 24px; border-radius: 14px; }
  .light { background: #fbfaf7; border: 1px solid #dedbd2; }
  .dark { background: #17191c; color: #e9e7e1; border: 1px solid #2a2d31; }
  h2 { margin: 0 0 16px; font-size: 13px; letter-spacing: .06em; text-transform: uppercase; opacity: .6; }
  .dark-bar { display: flex; gap: 16px; align-items: center; justify-content: space-between; flex-wrap: wrap; margin: 0 28px; padding: 12px 18px; border-radius: 12px; background: #17191c; color: #e9e7e1; }
  p.hint { margin: 18px 28px 32px; text-align: center; font-size: 13px; opacity: .6; }
  p.hint code { white-space: nowrap; }
</style></head>
<body>
  <header><strong>Compact, for a top bar</strong><claude-usage compact src="/api/claude-usage"></claude-usage></header>
  <main>
    <section class="panel light"><h2>Claude usage</h2><claude-usage src="/api/claude-usage"></claude-usage></section>
    <section class="panel dark"><h2>Claude usage</h2><claude-usage src="/api/claude-usage"></claude-usage></section>
  </main>
  <div class="dark-bar"><span>Compact on a dark bar</span><claude-usage compact src="/api/claude-usage"></claude-usage></div>
  <p class="hint">${args['env-file'] ? 'Your real subscriptions.' : 'Simulated subscriptions: <code>node examples/demo.js --env-file &lt;path&gt;</code> shows real ones.'}</p>
</body></html>`;

createServer((req, res) => {
  // Only this machine's own names: a site that points its name at 127.0.0.1 can't read the view.
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(req.headers.host ?? '')) return res.writeHead(421).end();
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/api/claude-usage') return usage(req, res);
  if (path === '/claude-usage.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); return res.end(element); }
  if (path === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page); }
  res.writeHead(404).end();
}).listen(Number(args.port), '127.0.0.1', () => console.log(`Usage view: http://localhost:${args.port}`));
