# claude-subscription-pool

[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) runs that hit a usage limit
continue on your next Claude subscription, in the same session. List multiple Claude Pro, Max or Ultra
subscriptions: every run takes the first one that has room, and when it hits its 5-hour or weekly limit, the
session resumes on the next. You also see every subscription's 5-hour and weekly usage, in your app or your terminal.

<img src="docs/usage-view.png" alt="Usage view: three Claude subscriptions with their 5-hour and weekly usage limits and reset times, in light and dark mode" width="720">

## The problem

When a plan runs out, Claude Code stops with a message like one of these:

```text
You've hit your 5-hour limit · resets 5:30pm
You've hit your weekly limit · resets Mon 12:00am
5-hour limit reached ∙ resets 2am
Claude AI usage limit reached
```

In an agent, bot or job queue built on the Agent SDK, the run ends there with a rate-limit error, and the work
waits until the window resets, hours or days later. A second subscription doesn't help by itself: nothing moves
the run over to it, and the SDK reports a plan's usage only on the replies of a running query, so you can't see
which subscription has room. This library does both:

- **Failover mid-run.** At a limit, the session is resumed on the next free subscription with a short
  "continue" prompt. Claude Code's limit notice and error result are dropped when the run moves on.
- **Back to the first one** as soon as its window resets. Subscriptions are used in your order, not round-robin.
- **Per-model limits.** A weekly Opus limit stops only Opus runs; Sonnet keeps using that subscription.
- **Usage per subscription**, read from the rate-limit data on every reply, plus an on-demand check
  (one tiny Haiku request each). Includes a `<claude-usage>` web component, an HTTP handler and a CLI.
- **Plan before money.** A subscription that only runs on paid extra usage is used after the ones with plan left.
- **Revoked or expired tokens** are skipped instead of failing every run.
- No runtime dependencies besides the Agent SDK. Plain ESM with TypeScript declarations. Node 22+.

## Install

```sh
npm install claude-subscription-pool @anthropic-ai/claude-agent-sdk
```

Make a token for each subscription with `claude setup-token` (signed in to that account), and list them
in order of preference:

```sh
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…        # tried first
CLAUDE_CODE_OAUTH_TOKEN_2=sk-ant-oat01-…
CLAUDE_CODE_OAUTH_TOKEN_3=sk-ant-oat01-…
CLAUDE_CODE_OAUTH_TOKEN_2_LABEL=Work          # optional: its name in the usage view
```

Any number works, gaps are fine, and a repeated token counts once.

## Quick start

```js
import { createPool, accountsFromEnv, fileStore, UsageLimitError } from 'claude-subscription-pool';

const pool = createPool({
  accounts: accountsFromEnv(),                  // the variables above
  store: fileStore('./data/claude-pool.json'),  // remembers limits across restarts (optional)
  defaultModel: 'opus',
});

try {
  for await (const message of pool.query({ prompt: 'Refactor the auth module', options: { model: 'opus', cwd: repo } })) {
    // exactly what the SDK's query() yields
  }
} catch (error) {
  if (!(error instanceof UsageLimitError)) throw error;
  // Every subscription is out. error.retryAt is when the first frees up; error.sessionId resumes the work.
}
```

`pool.query()` takes the SDK's `{ prompt, options }`. It sets `options.env` to your env (`process.env`
by default) without any credential variable, plus the chosen subscription's token. A run sees exactly
one credential: the other tokens are not in its environment. That is not a sandbox, though: the agent runs
as your OS user and its tools can read what you can, such as your `.env` file or, on Linux, the environment
your program started with (`/proc/<pid>/environ`). To keep the tokens from an agent that might be told to
look for them, run it in Claude Code's sandbox, as another user or in a container.

When it moves on, you get a second `system`/`init` message for the resumed session, and
`onSwitch({ from, to, reason, limit, sessionId })` is called if you pass it. Change what the next
subscription is told with `continuePrompt`. A run with `persistSession: false` has no session to resume:
a string prompt starts over on the next subscription, and streamed input throws `UsageLimitError`.

## How it decides

| Situation | What happens |
|---|---|
| Every run | The first subscription not stopped for this model. Then one running on extra usage. Then the one that frees up first. |
| A request is refused at a limit | That subscription is stopped until the limit's reset (from the rate-limit event), for the models the limit covers. |
| A limit without a reset time | One tiny request asks that plan for its windows. A visible limit stops it until that reset. With no limit visible, it was most likely a short slowdown, so it sits out 10 minutes. With no answer, it sits out until its soonest known reset, else an hour. |
| A weekly per-model window (`seven_day_opus`, `seven_day_sonnet`) | Stops only that model family. A run with no model set counts every limit. |
| A reply shows a window clear again | Its stop is lifted. A request that goes through lifts guessed stops too. |
| The token is refused (expired, revoked, account on hold) | The run moves on. The subscription sits out an hour and shows the error in the usage view. |
| Every subscription is out | The query tries the one that frees up first (its stop may be stale, and a refused request costs nothing). If that is refused too, it throws `UsageLimitError` with `retryAt`. |
| The SDK's fallback model rescues the run | Nothing moves. The limit is still recorded for the next run. |

Usage readings and stops are kept per subscription under an id derived from a hash of the token. Reordering
your tokens keeps their history, and the state never contains a token.

## The usage view

Serve the snapshot from your server:

```js
import { createServer } from 'node:http';
import { usageHandler } from 'claude-subscription-pool';

const usage = usageHandler(pool);   // GET: snapshot; POST: start a check, answers 202 at once
createServer((req, res) => (req.url === '/api/claude-usage' ? usage(req, res) : app(req, res)));
```

It works as Express/Connect middleware too (`app.use('/api/claude-usage', usageHandler(pool))`). It has
no access control of its own, so mount it behind your app's auth. It refuses (403) a POST that a browser
marks as coming from another site, so another page can't make your browser start checks.

Show it in the page:

```html
<script type="module" src="/claude-usage.js"></script>   <!-- serve node_modules/claude-subscription-pool/src/element.js -->
<claude-usage src="/api/claude-usage"></claude-usage>
<claude-usage compact src="/api/claude-usage"></claude-usage>   <!-- one line per subscription, for a top bar -->
```

The element has no imports, so you can serve it as it is or bundle it (`import 'claude-subscription-pool/element'`).
It reloads every 60 s (`poll`), and every 2 s while a check runs. When opened, it asks Claude for fresh
readings if one is older than 10 minutes or a window has reset since (`stale-after`, in minutes; `0` turns
that off). `no-refresh` hides the button. Text color and font come from your page. The bar colors are
`--claude-usage-low | mid | high`, the track is `--claude-usage-track`, and the parts are
`::part(account | row | bar | button | compact)`. Without `src`, set `element.data = pool.snapshot()`
yourself; the button then fires `claude-usage-refresh`.

`node examples/demo.js` serves a demo with simulated subscriptions at http://localhost:4319.
`--env-file .env` shows your real ones.

### Snapshot

```js
pool.snapshot()
// {
//   checking: false,
//   updatedAt: '2026-12-04T11:02:13.000Z',
//   accounts: [{
//     id: 'sub-1f3a9c2e', label: 'Subscription 1', kind: 'subscription',
//     inUse: true,                  // what a run of defaultModel takes now
//     state: 'available',           // or 'limited', or 'extra_usage'
//     limitedUntil: null, readAt: '2026-12-04T11:02:13.000Z',
//     error: null,                  // or { code: 'account' | 'no_data' | 'timeout' | 'failed', message }
//     windows: [
//       { id: 'five_hour', label: '5-hour', percent: 13, resetsAt: '…', status: 'allowed', reset: false, readAt: '…' },
//       { id: 'seven_day', label: 'Weekly', percent: 58, resetsAt: '…', status: 'allowed', reset: false, readAt: '…' },
//     ],
//   }],
// }
```

`pool.refresh()` asks every subscription for fresh readings. It runs one check at a time, at most every
30 s unless `{ force: true }`, and resolves to a new snapshot. `pool.subscribe(listener)` hears about
every change, for example to push it over SSE.

### CLI

```sh
npx claude-subscription-pool --env-file .env
```

```
Subscription 1  in use
  5-hour    ███░░░░░░░░░░░░░░░░░   13%  resets 15:50
  Weekly    ████████████░░░░░░░░   58%  resets Sun 02:00

Subscription 2
  5-hour    █████████░░░░░░░░░░░   46%  resets 15:20
  Weekly    ██████████████████░░   91%  resets Mon 08:00
```

Times are in your locale. `--json` prints the snapshot as JSON. `--state <file>` reads and keeps a pool's state file, and
`--no-check` shows what is known without asking Claude. A state file has one writer: while the pool that
keeps it runs, add `--no-check`, which only reads it.

## Your own run loop

If your app runs the SDK itself (a job queue, streamed input, resuming later), use the pieces:

```js
import { query } from '@anthropic-ai/claude-agent-sdk';

const account = pool.pick(model);                  // null only without accounts
const run = pool.track(account, { model });
for await (const message of query({ prompt, options: { model, env: pool.envFor(account) } })) {
  if (run.observe(message)) continue;              // records usage; true for Claude Code's limit notices
  handle(message);
}
if (run.limit || run.accountError) {
  const { next, retryAt } = await pool.handleLimit(account, { model, limit: run.limit });
  if (next) resumeOn(next, run.sessionId);         // e.g. query({ prompt: 'Continue…', options: { resume: run.sessionId, env: pool.envFor(next) } })
  else scheduleAt(retryAt, run.sessionId);         // every subscription is out until retryAt
}
```

Other pool methods:

- `pool.freeAt(model)`: when a subscription can take this model (now when one can).
- `pool.limitedUntil(account, model)`: when this account can take this model again.
- `pool.record(account, rateLimitInfo)`: records a `rate_limit_info` you got elsewhere.
- `pool.markLimited(account, { until, kind? })`: stops an account yourself.
- `pool.close()`: ends running checks.

The functions that read SDK messages are exported too: `detectLimit`, `detectAccountError`,
`readWindows`, `limitsReached`, `appliesTo`, `modelFamily`, `windowLabel`.

## Options

| `createPool({ … })` | Default | |
|---|---|---|
| `accounts` | `[]` | Token strings, `{ token, label?, id? }`, or `{ apiKey, label?, id? }`. `accountsFromEnv()` reads the env. |
| `store` | none | Keeps state across restarts. `fileStore(path)`, or any `{ load(), save(state) }`, e.g. a row in your database. |
| `defaultModel` | `null` | The model `pick()` and the snapshot's `inUse` judge limits for. `null` counts every limit. |
| `sdk` | `import('@anthropic-ai/claude-agent-sdk')` | The SDK module, or a function that returns it. |
| `refreshIntervalMs` | 30 s | Least time between two checks, unless forced. |
| `probeModel`, `probeTimeoutMs`, `probeDir`, `probeEnv` | `'haiku'`, 60 s, a private temp folder, `process.env` | The usage check's request. `probeDir` is its working and config folder: give it one only you can open. |
| `slowdownMs`, `unknownLimitMs`, `accountErrorMs` | 10 min, 1 h, 1 h | How long an account sits out in the cases above. |
| `onError` | one warning per message | Store, listener and usage-check errors. |

`accountsFromEnv(env, { apiKey })` adds `ANTHROPIC_API_KEY` only when no token is set (`'fallback'`,
the default), always after the subscriptions (`'last'`, to pay per token once every plan is out), or
never (`'never'`).

## FAQ

### How do I keep an agent running when it hits a Claude usage limit?

Give the pool one token per subscription and call `pool.query()` where you called the SDK's `query()`
([Quick start](#quick-start)). At a limit, the session resumes on the next subscription with a short "continue"
prompt. When every subscription is out, it throws `UsageLimitError` with `retryAt`, when the first one frees up.

### Can I use multiple Claude subscriptions with the Agent SDK?

Yes. Make a token for each with `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN_2`, `_3` … in your order of preference. Each run gets exactly one of them in its env.

### How do I check my Claude 5-hour and weekly usage programmatically?

`pool.snapshot()` has every subscription's windows with their percent used and reset time, from the rate-limit
data on each reply. `pool.refresh()` asks for fresh readings with one tiny Haiku request per subscription. From
a shell, `npx claude-subscription-pool --json`. This works with `claude setup-token` tokens, which can't read the
claude.ai usage endpoint.

### Does a weekly Opus limit stop Sonnet runs?

No. A weekly Opus limit (`seven_day_opus`) stops only Opus runs on that subscription; Sonnet and Haiku runs keep
using it. The 5-hour and overall weekly limits stop every model.

### Is this an account switcher for the `claude` CLI?

No. It's a library for programs that run Claude through the Agent SDK: agents, bots, job queues, self-hosted
tools. It doesn't change the account of an interactive Claude Code session. Its [CLI](#cli) shows the usage of
every subscription either way.

### Can I use it in a product other people use?

Not with subscription tokens: Anthropic doesn't allow requests made for other people to go through Pro, Max or
Ultra credentials ([Terms](#notes)). Such a product runs on API keys, and the pool takes those as accounts too
(`{ apiKey }`).

## Notes

- **Where usage comes from.** Anthropic sends a plan's windows as headers on every reply, and the SDK
  passes them on as `rate_limit_event` messages. The claude.ai usage endpoint is not used: it needs a scope
  that `claude setup-token` tokens don't have. Readings cover the whole plan (Claude Code, claude.ai,
  other apps), so they age while you work elsewhere. A refused request or a check brings them up to date.
- **Sessions move between subscriptions** because Claude Code keeps them in its local config folder,
  which all of them share as long as you don't give each its own `CLAUDE_CONFIG_DIR`. Thinking blocks
  that another account produced are dropped by the API instead of failing.
- **Secrets.** An account's token is not enumerable (logging or `JSON.stringify` doesn't print it). The
  state file holds ids, readings and stops only, with mode 0600. Error messages are fixed words, because
  SDK errors can contain request headers. Each run's environment has one token, but the agent still runs
  as your user ([Quick start](#quick-start)).
- **Terms.** Subscription tokens are for your own use. Anthropic's plan limits assume ordinary, individual use
  of Claude Code and the Agent SDK, and requests made on behalf of other people must not go through Pro, Max
  or Ultra credentials: a product others use runs on API keys
  ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). Make sure your use fits
  Anthropic's terms.
- **Not affiliated with Anthropic.** An independent open-source project, not made or endorsed by Anthropic.

## License

MIT
