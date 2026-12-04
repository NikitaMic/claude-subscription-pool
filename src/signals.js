// Reading what the Claude Agent SDK says about plan limits.
//
// Every reply from Anthropic carries the plan's rate-limit headers, and the SDK passes them on as
// `rate_limit_event` messages. Newer Claude Code versions add `unifiedWindows`, every window at once;
// older ones report only the window the event names. Utilization is a fraction (0.59 is 59%) and
// reset times are epoch seconds.

const WINDOW_ID = /^[a-z0-9_]{1,40}$/;

/** Model families that can have their own weekly window (`seven_day_<family>`). */
export const MODEL_FAMILIES = Object.freeze(['opus', 'sonnet', 'haiku', 'fable']);

/** Reserved stop kinds: a limit whose window is unknown, and a credential Anthropic refused. */
export const UNKNOWN_LIMIT = '';
export const ACCOUNT_ERROR = '#account';

// What Claude Code says when a plan limit stops it, e.g. "You've hit your 5-hour limit · resets 5:30pm".
const LIMIT_TEXT = /\b(?:hit your|reached your)\b[^\n]{0,40}\blimit\b|usage limit reached/i;

// Assistant-message errors that mean this credential can't be used at all right now.
const ACCOUNT_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'billing_error']);

const fraction = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);
const epochMs = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : null);
const statusOf = (v) => (typeof v === 'string' && v ? v.slice(0, 40) : null);
const windowId = (v) => (typeof v === 'string' && WINDOW_ID.test(v) ? v : null);
const isObject = (v) => v !== null && typeof v === 'object';

/** The model family of a model name or alias, or null when unknown (then every limit counts for it). */
export function modelFamily(model) {
  if (typeof model !== 'string') return null;
  const name = model.toLowerCase();
  return MODEL_FAMILIES.find((family) => name.includes(family)) ?? null;
}

/** The model family a limit of this kind covers ('opus' for seven_day_opus), or null when it covers every model. */
export function limitFamily(kind) {
  const scoped = /^seven_day_([a-z]+)$/.exec(kind)?.[1];
  return scoped && MODEL_FAMILIES.includes(scoped) ? scoped : null;
}

/** Whether a limit of this kind stops runs of this model: a weekly per-model window stops only its family. */
export function appliesTo(kind, model) {
  const scoped = limitFamily(kind);
  if (!scoped) return true;
  const family = modelFamily(model);
  return family === null || family === scoped;
}

/**
 * The usage windows in one `rate_limit_info`, by window id. Windows without a utilization are left out.
 * @returns {Record<string, { utilization: number, resetsAt: number | null, status: string | null }>}
 */
export function readWindows(info) {
  const windows = {};
  const add = (id, w) => {
    const utilization = fraction(w?.utilization);
    if (!windowId(id) || utilization === null) return;
    windows[id] = { utilization, resetsAt: epochMs(w.resetsAt), status: statusOf(w.status) };
  };
  if (isObject(info?.unifiedWindows)) for (const [id, w] of Object.entries(info.unifiedWindows)) add(id, w);
  else if (isObject(info)) add(info.rateLimitType, info);
  return windows;
}

/**
 * The limits one `rate_limit_info` says are reached, each with its reset time (ms).
 *
 * A refused request (status `rejected`) is one. So is a window marked rejected while the request still
 * went through, like the weekly Opus window on a Haiku request. While extra usage pays for the request,
 * such a window is `soft`: the plan still runs, but costs money. The extra-usage window itself is never a
 * limit (rejected there means extra usage is off). Limits without a reset time are left out.
 * @returns {Array<{ kind: string, until: number, soft: boolean }>}
 */
export function limitsReached(info) {
  if (!isObject(info)) return [];
  const out = [];
  const refused = info.status === 'rejected';
  if (refused) out.push({ kind: windowId(info.rateLimitType) ?? UNKNOWN_LIMIT, until: epochMs(info.resetsAt), soft: false });
  if (isObject(info.unifiedWindows)) {
    const soft = !refused && info.isUsingOverage === true;
    for (const [id, w] of Object.entries(info.unifiedWindows)) {
      if (w?.status === 'rejected' && id !== 'overage' && windowId(id)) out.push({ kind: id, until: epochMs(w.resetsAt), soft });
    }
  }
  return out.filter((limit) => limit.until !== null);
}

/** The windows one `rate_limit_info` reports as not reached (their earlier stops no longer hold). */
export function windowsClear(info) {
  if (!isObject(info)) return [];
  const clear = (status) => status === 'allowed' || status === 'allowed_warning';
  if (isObject(info.unifiedWindows)) {
    return Object.entries(info.unifiedWindows).filter(([id, w]) => windowId(id) && clear(w?.status)).map(([id]) => id);
  }
  const id = windowId(info.rateLimitType);
  return id && clear(info.status) ? [id] : [];
}

/** Whether the request this `rate_limit_info` came with went through. */
export function requestAllowed(info) {
  return info?.status === 'allowed' || info?.status === 'allowed_warning';
}

const textOf = (message) => (Array.isArray(message?.message?.content) ? message.message.content : [])
  .filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');

/**
 * The plan limit one SDK message reports, or null. `until` is the reset time (ms) when the message
 * carries one: only a refused `rate_limit_event` does; Claude Code's own notice and error result don't.
 * @returns {{ kind: string, until: number | null } | null}
 */
export function detectLimit(message) {
  if (!isObject(message)) return null;
  if (message.type === 'rate_limit_event' && message.rate_limit_info?.status === 'rejected') {
    const info = message.rate_limit_info;
    return { kind: windowId(info.rateLimitType) ?? UNKNOWN_LIMIT, until: epochMs(info.resetsAt) };
  }
  if (message.type === 'assistant') {
    // Claude Code's notices are synthetic messages; a model's own words about limits are not a limit.
    if (message.error === 'rate_limit') return { kind: UNKNOWN_LIMIT, until: null };
    if (message.message?.model === '<synthetic>' && LIMIT_TEXT.test(textOf(message))) return { kind: UNKNOWN_LIMIT, until: null };
  }
  if (message.type === 'result' && message.is_error && typeof message.result === 'string' && LIMIT_TEXT.test(message.result)) {
    return { kind: UNKNOWN_LIMIT, until: null };
  }
  return null;
}

/** The credential error one SDK message reports (an expired or revoked token, a held account), or null. */
export function detectAccountError(message) {
  if (message?.type === 'assistant' && ACCOUNT_ERRORS.has(message.error)) return message.error;
  if (message?.type === 'auth_status' && typeof message.error === 'string' && message.error) return 'authentication_failed';
  return null;
}

const LABELS = { five_hour: '5-hour', seven_day: 'Weekly', overage: 'Extra usage' };
const ORDER = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
const words = (id) => id.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

/** A short label for a window id: '5-hour', 'Weekly', 'Weekly · Opus', 'Extra usage' … */
export function windowLabel(id) {
  if (LABELS[id]) return LABELS[id];
  if (id.startsWith('seven_day_')) return `Weekly · ${words(id.slice('seven_day_'.length))}`;
  return words(id);
}

/** Sort order for windows: 5-hour, weekly, weekly per model, the rest by name, extra usage last. */
export function compareWindows(a, b) {
  const rank = (id) => (id === 'overage' ? 1e3 : ORDER.includes(id) ? ORDER.indexOf(id) : 100);
  return rank(a) - rank(b) || a.localeCompare(b);
}
