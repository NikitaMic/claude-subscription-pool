// A stand-in for the Claude Agent SDK. Each credential answers as `script[credential](call)` says:
// `{ messages, refused, accountError, throws, noResult, sessionId }`. A call is a usage check (`probe`)
// when it is the pool's tiny 'Reply with OK.' request.
export const START = Date.parse('2026-12-04T12:00:00.000Z');
export const seconds = (ms) => Math.floor(ms / 1000);

export function clock(start = START) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  now.set = (ms) => { t = ms; };
  return now;
}

export function fakeSdk(script = {}) {
  const calls = [];
  const sdk = {
    query({ prompt, options = {} }) {
      const env = options.env ?? {};
      const credential = env.CLAUDE_CODE_OAUTH_TOKEN ?? env.ANTHROPIC_API_KEY;
      const call = { credential, prompt, options, probe: prompt === 'Reply with OK.' && options.persistSession === false };
      calls.push(call);
      return (async function* () {
        const plan = (await (script[credential] ?? (() => null))(call)) ?? {};
        if (plan.throwsBefore) throw plan.throwsBefore;
        yield { type: 'system', subtype: 'init', session_id: options.resume ?? plan.sessionId ?? 'session-1' };
        for (const message of plan.messages ?? []) {
          if (options.abortController?.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (typeof message === 'function') await message(call);
          else yield message;
        }
        if (plan.throws) throw plan.throws;
        if (plan.refused) {
          yield notice("You've hit your 5-hour limit · resets 5:30pm (UTC)", 'rate_limit');
          yield { type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit · resets 5:30pm (UTC)" };
        } else if (plan.accountError) {
          yield notice('Invalid API key · Please run /login', plan.accountError);
          yield { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' };
        } else if (!plan.noResult) {
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.' };
        }
      })();
    },
  };
  return { sdk, calls };
}

export const event = (info) => ({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' });
export const text = (t) => ({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: t }] }, parent_tool_use_id: null });
export const notice = (t, error) => ({ type: 'assistant', error, message: { model: '<synthetic>', content: [{ type: 'text', text: t }] }, parent_tool_use_id: null });

/** A refused request: the rate-limit event, then Claude Code's notice and error result. */
export const refusal = (resetsAtMs, rateLimitType = 'five_hour') => ({
  refused: true,
  messages: [event({ status: 'rejected', rateLimitType, resetsAt: seconds(resetsAtMs), utilization: 1 })],
});

/** An answer whose reply carries these windows: `{ five_hour: [0.4, resetsAtMs, status?] }`. */
export const windows = (spec, extra = {}) => event({
  status: 'allowed',
  unifiedWindows: Object.fromEntries(Object.entries(spec).map(([id, [utilization, resetsAt, status = 'allowed']]) => [id, { utilization, resetsAt: seconds(resetsAt), status }])),
  ...extra,
});

export async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}
