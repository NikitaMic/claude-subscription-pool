// A pool of Claude accounts: which one a run takes, what each one's usage is, and moving on at a limit.
//
// Every run takes the first account that isn't stopped at a limit for the run's model. Each account
// keeps its usage windows (from every reply's rate-limit event) and its limit stops (a limit Anthropic
// says is reached, until its reset). When every account is stopped, a run takes the one that frees up
// first: readings age as the same plans are used in Claude Code and claude.ai, and a refused request
// costs nothing and brings a fresh reading.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envFor, normalizeAccounts } from './accounts.js';
import {
  ACCOUNT_ERROR, UNKNOWN_LIMIT, appliesTo, compareWindows, detectAccountError, detectLimit, limitFamily, limitsReached,
  readWindows, requestAllowed, windowLabel, windowsClear,
} from './signals.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PROBE_PROMPT = 'Reply with OK.';

export const DEFAULT_CONTINUE_PROMPT = 'A Claude usage limit stopped the previous run; this one continues on another subscription. '
  + 'Continue the task from where it stopped, and check what is already done first.';

// Fixed words only: SDK errors can contain request headers, so their messages are never passed on.
const ERROR_MESSAGES = {
  account: 'Anthropic refused this credential (expired, revoked or on hold). For a subscription, make a new token with `claude setup-token`.',
  no_data: 'Claude sent no usage data back.',
  timeout: 'Claude did not answer in time. Try again in a minute.',
  failed: 'Could not check usage. Try again in a minute.',
};

/** Thrown by `pool.query()` when no account can take the run now. `retryAt` (ms) is when one frees up. */
export class UsageLimitError extends Error {
  constructor({ accountId = null, reason = 'limit', limit = null, retryAt = null, sessionId = null, unmovable = false } = {}) {
    const when = retryAt ? ` The first one frees up at ${new Date(retryAt).toISOString()}.` : '';
    super(unmovable
      ? `${reason === 'account' ? 'Anthropic refused this Claude account' : 'This Claude account is at a usage limit'}, and the run can't move to another one: `
        + 'streamed input without a session to resume (persistSession: false) can\'t be sent again.'
      : `${reason === 'account' ? 'No Claude account can run now: the last one tried was refused.' : 'Every Claude account is at a usage limit.'}${when}`);
    this.name = 'UsageLimitError';
    this.code = 'USAGE_LIMIT';
    Object.assign(this, { accountId, reason, limit, retryAt, sessionId });
  }
}

/** Thrown by `pool.query()` when the pool has no accounts. */
export class NoAccountsError extends Error {
  constructor() {
    super('No Claude account is configured. Set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY.');
    this.name = 'NoAccountsError';
    this.code = 'NO_ACCOUNTS';
  }
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const iso = (ms) => (finite(ms) ? new Date(ms).toISOString() : null);
// State is keyed by account ids and window ids, which may be any word ('constructor', '__proto__' …).
const dict = (entries = []) => Object.assign(Object.create(null), Object.fromEntries(entries));
const toMs = (v) => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : v);
// 0.29 is 29%, not 28 (0.29 * 100 is 28.999…).
const percentOf = (utilization) => Math.floor(Math.round(utilization * 1000) / 10);

function warnOnce() {
  const seen = new Set();
  return (error) => {
    if (seen.has(error?.message)) return;
    seen.add(error?.message);
    console.warn(`claude-subscription-pool: ${error?.message ?? error}`);
  };
}

// A loaded state keeps only what the pool itself would have written: a hand-edited or damaged
// reading (a utilization of 5, or 1e400, which JSON reads as Infinity) is left out.
function cleanState(loaded, ids) {
  const state = { version: 1, accounts: dict() };
  for (const [id, s] of Object.entries(loaded?.accounts ?? {})) {
    if (!ids.has(id) || !s || typeof s !== 'object') continue;
    const windows = Object.entries(s.windows ?? {})
      .filter(([, w]) => finite(w?.at) && finite(w.utilization) && w.utilization >= 0 && w.utilization <= 1)
      .map(([kind, w]) => [kind, {
        utilization: w.utilization, resetsAt: finite(w.resetsAt) ? w.resetsAt : null,
        status: typeof w.status === 'string' ? w.status.slice(0, 40) : null, at: w.at,
      }]);
    const stops = Object.entries(s.stops ?? {}).filter(([, stop]) => finite(stop?.until))
      .map(([kind, stop]) => [kind, { until: stop.until, soft: stop.soft === true, at: finite(stop.at) ? stop.at : 0 }]);
    state.accounts[id] = { windows: dict(windows), stops: dict(stops) };
  }
  return state;
}

// A folder only this user can open: made when missing, refused when it is a link or someone else's.
function privateFolder(path) {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory()) return false;
    const uid = process.getuid?.();
    if (uid === undefined) return true; // Windows: the temp folder is the user's own
    if (info.uid !== uid) return false;
    if (info.mode & 0o077) chmodSync(path, 0o700);
    return true;
  } catch { return false; }
}

/** Create a pool. See the README for the options. */
export function createPool(options = {}) {
  const {
    accounts: configs = [],
    store = null,
    defaultModel = null,
    sdk = null,
    refreshIntervalMs = 30_000,
    probeModel = 'haiku',
    probeTimeoutMs = 60_000,
    probeDir = null,
    probeEnv = process.env,
    slowdownMs = 10 * MINUTE,
    unknownLimitMs = HOUR,
    accountErrorMs = HOUR,
    now = Date.now,
    onError = warnOnce(),
  } = options;

  const accounts = Object.freeze(normalizeAccounts(configs));
  const byId = new Map(accounts.map((account) => [account.id, account]));
  let state;
  try { state = cleanState(store?.load(), byId); } catch (error) { onError(error); state = cleanState(null, byId); }

  const errors = new Map(); // account id -> error code of its last check or run
  const probes = new Map(); // account id -> the usage check running for it
  const controllers = new Set();
  const listeners = new Set();
  let refreshing = null, lastRefresh = -Infinity, notifyQueued = false, sdkPromise = null, closed = false;

  const idOf = (ref) => (typeof ref === 'string' ? ref : ref?.id);
  const accountOf = (ref) => byId.get(idOf(ref));
  const slot = (id) => (state.accounts[id] ??= { windows: dict(), stops: dict() });

  // A usage check runs Claude Code with this folder as its working and config folder. The default's
  // name, in the shared temp folder, is easy to guess: someone else could make it first and read or
  // plant what Claude Code keeps there. So it is used only while it is a private folder of ours; if it
  // isn't, the pool makes one with a random name (removed on close()).
  const sharedProbeDir = join(tmpdir(), `claude-subscription-pool-${process.getuid?.() ?? 'probe'}`);
  let ownProbeDir = null;
  function probeFolder() {
    if (probeDir) { mkdirSync(probeDir, { recursive: true, mode: 0o700 }); return probeDir; }
    if (ownProbeDir && privateFolder(ownProbeDir)) return ownProbeDir;
    if (privateFolder(sharedProbeDir)) return sharedProbeDir;
    ownProbeDir = mkdtempSync(join(tmpdir(), 'claude-subscription-pool-'));
    return ownProbeDir;
  }

  function save() {
    const t = now();
    for (const s of Object.values(state.accounts)) {
      for (const [kind, stop] of Object.entries(s.stops)) if (!(stop.until > t)) delete s.stops[kind];
    }
    if (store) { try { store.save(state); } catch (error) { onError(error); } }
    notify();
  }

  function notify() {
    if (notifyQueued || !listeners.size) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      const snap = snapshot();
      for (const listener of listeners) { try { listener(snap); } catch (error) { onError(error); } }
    });
  }

  // A hard stop outranks a soft one; between two of a kind, the later end wins.
  function addStop(id, kind, until, soft = false) {
    const t = now();
    if (!(until > t)) return;
    const stops = slot(id).stops, old = stops[kind];
    if (old && old.until > t) {
      if (!old.soft && soft) return;
      if (old.soft === soft && old.until >= until) return;
    }
    stops[kind] = { until, soft, at: t };
  }

  /** The hard and soft stops on an account for a model: until when (ms), or null. */
  function stopsFor(id, model, t = now()) {
    let hard = null, soft = null;
    for (const [kind, stop] of Object.entries(state.accounts[id]?.stops ?? {})) {
      if (!(stop.until > t) || !appliesTo(kind, model)) continue;
      if (stop.soft) soft = Math.max(soft ?? 0, stop.until);
      else hard = Math.max(hard ?? 0, stop.until);
    }
    return { hard, soft };
  }

  function record(accountId, info) {
    const account = accountOf(accountId);
    if (!account || !info || typeof info !== 'object') return false;
    const t = now(), s = slot(account.id);
    const windows = Object.entries(readWindows(info));
    for (const [kind, w] of windows) {
      const old = s.windows[kind];
      s.windows[kind] = {
        utilization: w.utilization,
        resetsAt: w.resetsAt ?? (old?.resetsAt > t ? old.resetsAt : null),
        status: w.status ?? old?.status ?? null,
        at: t,
      };
    }
    for (const kind of windowsClear(info)) delete s.stops[kind];
    if (requestAllowed(info)) {
      // The request went through: the credential works, and no limit that covers every model holds (a
      // per-model one may: this request may have been another model's). While extra usage pays for
      // requests, only the windows the reading names say what is clear.
      const paid = info.isUsingOverage === true;
      for (const kind of Object.keys(s.stops)) {
        if (kind === UNKNOWN_LIMIT || kind === ACCOUNT_ERROR || (!paid && !limitFamily(kind))) delete s.stops[kind];
      }
      if (errors.get(account.id) === 'account') errors.delete(account.id);
    }
    for (const limit of limitsReached(info)) addStop(account.id, limit.kind, limit.until, limit.soft);
    if (windows.length) errors.delete(account.id);
    save();
    return windows.length > 0;
  }

  /** @param {string | null} [model] @param {{ exclude?: Iterable<string | { id: string }> }} [options] */
  function pick(model = defaultModel, { exclude } = {}) {
    const skip = new Set([...(exclude ?? [])].map(idOf));
    const t = now();
    const candidates = accounts.filter((a) => !skip.has(a.id)).map((account) => ({ account, ...stopsFor(account.id, model, t) }));
    const choice = candidates.find((c) => !c.hard && !c.soft)
      ?? candidates.find((c) => !c.hard)
      ?? candidates.reduce((best, c) => (!best || c.hard < best.hard ? c : best), null);
    return choice?.account ?? null;
  }

  const limitedUntil = (accountId, model = defaultModel) => stopsFor(accountOf(accountId)?.id, model).hard;

  function freeAt(model = defaultModel) {
    if (!accounts.length) return null;
    const t = now();
    return Math.min(...accounts.map((a) => stopsFor(a.id, model, t).hard ?? t));
  }

  /** @param {string | { id: string }} accountId @param {{ until: number | Date | string, kind?: string, soft?: boolean }} options */
  function markLimited(accountId, { until, kind = UNKNOWN_LIMIT, soft = false }) {
    const account = accountOf(accountId);
    if (!account) throw new TypeError(`Unknown account ${JSON.stringify(idOf(accountId))}`);
    const end = toMs(until);
    if (!Number.isFinite(end)) throw new TypeError('markLimited needs `until`: a time in ms, a Date or an ISO string');
    addStop(account.id, kind, end, soft);
    save();
  }

  function markAccountError(accountId) {
    addStop(accountId, ACCOUNT_ERROR, now() + accountErrorMs);
    errors.set(accountId, 'account');
    save();
  }

  const nextReset = (id, t = now()) => Object.values(state.accounts[id]?.windows ?? {})
    .map((w) => w.resetsAt).filter((r) => r > t).sort((a, b) => a - b)[0] ?? null;

  // After a limit: the account counts as stopped for this model until a reset. A refusal that came with
  // its reset time recorded that already. Without one, one tiny request asks that plan for its windows:
  // if they show no limit for this model, it was most likely a short slowdown on Anthropic's side and the
  // account sits out `slowdownMs`; if nothing came back, until its soonest known reset, else `unknownLimitMs`.
  async function settle(account, model, limit, signal) {
    if (limit?.until > now()) { addStop(account.id, limit.kind ?? UNKNOWN_LIMIT, limit.until); save(); }
    if (stopsFor(account.id, model).hard) return;
    let seen = false;
    if (account.kind === 'subscription' && !signal?.aborted) seen = (await probe(account, signal)).seen;
    if (stopsFor(account.id, model).hard) return;
    const t = now();
    addStop(account.id, UNKNOWN_LIMIT, account.kind !== 'subscription' || seen ? t + slowdownMs : (nextReset(account.id, t) ?? t + unknownLimitMs));
    save();
  }

  function decide(model, exclude) {
    const next = pick(model, { exclude });
    return { next: next && !stopsFor(next.id, model).hard ? next : null, retryAt: freeAt(model) };
  }

  /** @param {string | { id: string }} accountId @param {{ model?: string | null, limit?: { kind: string, until: number | null } | null, signal?: AbortSignal }} [options] */
  async function handleLimit(accountId, { model = defaultModel, limit = null, signal } = {}) {
    const account = accountOf(accountId);
    if (!account) throw new TypeError(`Unknown account ${JSON.stringify(idOf(accountId))}`);
    await settle(account, model, limit, signal);
    return decide(model, [account.id]);
  }

  function track(accountRef, { model = defaultModel } = {}) {
    const account = accountOf(accountRef);
    if (!account) throw new TypeError('track() needs an account of this pool');
    let sessionId = null, limit = null, accountError = null, result = null;
    const succeeded = () => !!result && !result.is_error && result.subtype === 'success';
    return {
      account,
      model,
      get sessionId() { return sessionId; },
      get result() { return result; },
      get succeeded() { return succeeded(); },
      get limit() { return succeeded() ? null : limit; },
      get accountError() { return succeeded() ? null : accountError; },
      observe(message) {
        if (!message || typeof message !== 'object') return false;
        if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string') sessionId = message.session_id;
        if (message.type === 'rate_limit_event') record(account.id, message.rate_limit_info);
        const reached = detectLimit(message), refused = detectAccountError(message);
        if (reached && (!limit || (reached.until && !limit.until))) limit = reached;
        if (refused) accountError = refused;
        if (message.type === 'assistant') {
          if (reached || refused) return true;
          // The run went on (a fallback model, another request): what came before didn't stop it.
          limit = null;
          accountError = null;
          return false;
        }
        if (message.type === 'result') {
          result = message;
          return !succeeded() && !!(limit || accountError);
        }
        return false;
      },
    };
  }

  function loadSdk() {
    sdkPromise ??= (async () => {
      let loaded = sdk;
      if (typeof loaded === 'function') loaded = await loaded();
      else if (!loaded) {
        try { loaded = await import('@anthropic-ai/claude-agent-sdk'); } catch (error) {
          if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
          throw new Error('claude-subscription-pool needs the Claude Agent SDK: npm install @anthropic-ai/claude-agent-sdk (or pass `sdk` to createPool).');
        }
      }
      if (typeof loaded?.query !== 'function') throw new TypeError('`sdk` must be the Claude Agent SDK module, or a function that returns it.');
      return loaded;
    })().catch((error) => { sdkPromise = null; throw error; });
    return sdkPromise;
  }

  /** @param {import('./index.js').QueryParams} params */
  async function* query({ prompt, options: runOptions = {}, model, continuePrompt = DEFAULT_CONTINUE_PROMPT, onSwitch }) {
    if (!accounts.length) throw new NoAccountsError();
    const { query: sdkQuery } = await loadSdk();
    const runModel = model ?? runOptions.model ?? defaultModel;
    const signal = runOptions.abortController?.signal;
    const tried = new Set();
    let account = pick(runModel), nextPrompt = prompt, nextOptions = runOptions;
    for (;;) {
      tried.add(account.id);
      const run = track(account, { model: runModel });
      const held = []; // Claude Code's limit notices: passed on only if the run goes on after all
      let failure = null;
      try {
        for await (const message of sdkQuery({ prompt: nextPrompt, options: { ...nextOptions, env: envFor(account, runOptions.env) } })) {
          if (run.observe(message)) { held.push(message); continue; }
          while (held.length) yield held.shift();
          yield message;
        }
      } catch (error) { failure = error; }
      const { limit, accountError } = run;
      const stopped = !!(limit || accountError);
      if (stopped && !signal?.aborted) {
        if (accountError) markAccountError(account.id);
        else await settle(account, runModel, limit, signal);
      }
      // Stopped by its caller, before or during the check that settle() may run: the run ends here.
      if (signal?.aborted || !stopped) {
        if (failure) throw failure;
        yield* held;
        return;
      }
      const { next, retryAt } = decide(runModel, tried);
      const sessionId = run.sessionId;
      const resumable = !!sessionId && runOptions.persistSession !== false;
      const unmovable = !!next && !resumable && typeof prompt !== 'string';
      if (!next || unmovable) {
        throw new UsageLimitError({ accountId: account.id, reason: accountError ? 'account' : 'limit', limit, retryAt, sessionId, unmovable });
      }
      if (resumable) {
        // Every account shares the session: the next one resumes it where the limit stopped it.
        const { continue: _continue, sessionId: _sessionId, resumeSessionAt: _at, forkSession: _fork, ...rest } = runOptions;
        nextPrompt = continuePrompt;
        nextOptions = { ...rest, resume: sessionId };
      } else {
        nextPrompt = prompt;
        nextOptions = runOptions;
      }
      await onSwitch?.({ from: account, to: next, reason: accountError ? 'account' : 'limit', limit, sessionId });
      account = next;
    }
  }

  // One tiny request on one account: its reply carries that plan's current windows. Never throws.
  function probe(account, signal) {
    if (probes.has(account.id)) return probes.get(account.id);
    if (closed) return Promise.resolve({ seen: false, error: null });
    // The first await below runs after probes.set(), so the finally always finds this entry.
    const running = (async () => {
      const controller = new AbortController();
      controllers.add(controller);
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort(); // an 'abort' that already happened fires no event
      const timer = setTimeout(abort, probeTimeoutMs);
      let seen = false, error = null;
      try {
        const { query: sdkQuery } = await loadSdk();
        if (controller.signal.aborted) throw new Error('aborted');
        const dir = probeFolder();
        const q = sdkQuery({ prompt: PROBE_PROMPT, options: {
          cwd: dir, model: probeModel, systemPrompt: PROBE_PROMPT, tools: [], maxTurns: 1,
          settingSources: [], persistSession: false, abortController: controller,
          env: { ...envFor(account, probeEnv), CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
        } });
        for await (const message of q) {
          if (message?.type === 'rate_limit_event') seen = record(account.id, message.rate_limit_info) || seen;
          if (detectAccountError(message)) error = 'account';
        }
        if (!seen && !error) error = 'no_data';
      } catch (caught) {
        error ??= controller.signal.aborted && !signal?.aborted && !closed ? 'timeout' : 'failed';
        // The cause, for the logs. A system error (a folder that can't be made, a missing executable)
        // names only a path; of any other error just its name or code, as SDK errors can hold headers.
        if (error === 'failed' && !controller.signal.aborted) {
          const cause = caught?.syscall ? caught : new Error(`A usage check failed (${caught?.code ?? caught?.name ?? 'unknown error'}).`);
          try { onError(cause); } catch { /* a check never throws */ }
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        controllers.delete(controller);
        probes.delete(account.id);
      }
      if (signal?.aborted || closed) return { seen, error: null };
      if (error === 'account') markAccountError(account.id);
      else if (error) errors.set(account.id, error);
      else errors.delete(account.id);
      notify();
      return { seen, error };
    })();
    probes.set(account.id, running);
    return running;
  }

  /** @param {{ force?: boolean, signal?: AbortSignal }} [options] */
  function refresh({ force = false, signal } = {}) {
    if (refreshing) return refreshing;
    const subscriptions = accounts.filter((a) => a.kind === 'subscription');
    if (closed || !subscriptions.length || (!force && now() - lastRefresh < refreshIntervalMs)) return Promise.resolve(snapshot());
    lastRefresh = now();
    refreshing = (async () => {
      try {
        await loadSdk().catch((error) => { onError(error); throw error; }); // a setup error, not a failed check
        await Promise.all(subscriptions.map((account) => probe(account, signal)));
      } finally { refreshing = null; notify(); }
      return snapshot();
    })();
    notify();
    return refreshing;
  }

  function snapshot() {
    const t = now();
    const inUse = pick(defaultModel)?.id ?? null;
    const list = accounts.map((account) => {
      const s = state.accounts[account.id];
      const { hard, soft } = stopsFor(account.id, defaultModel, t);
      const rows = Object.entries(s?.windows ?? {}).filter(([, w]) => typeof w.utilization === 'number');
      const windows = rows.sort(([a], [b]) => compareWindows(a, b)).map(([id, w]) => {
        const reset = typeof w.resetsAt === 'number' && w.resetsAt <= t;
        return { id, label: windowLabel(id), percent: reset ? 0 : percentOf(w.utilization), resetsAt: iso(w.resetsAt), status: reset ? null : w.status, reset, readAt: iso(w.at) };
      });
      const readAt = rows.reduce((latest, [, w]) => Math.max(latest, w.at), -Infinity);
      const code = errors.get(account.id) ?? ((s?.stops[ACCOUNT_ERROR]?.until ?? 0) > t ? 'account' : null);
      return {
        id: account.id, label: account.label, kind: account.kind, inUse: account.id === inUse,
        state: hard ? 'limited' : soft ? 'extra_usage' : 'available', limitedUntil: iso(hard),
        readAt: iso(readAt), error: code ? { code, message: ERROR_MESSAGES[code] } : null, windows,
      };
    });
    const updated = list.map((a) => a.readAt).filter(Boolean).sort().at(-1) ?? null;
    return { checking: !!refreshing, updatedAt: updated, accounts: list };
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('subscribe() needs a function');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function close() {
    closed = true;
    for (const controller of controllers) controller.abort();
    await Promise.allSettled([...probes.values()]);
    if (ownProbeDir) { try { rmSync(ownProbeDir, { recursive: true, force: true }); } catch { /* the OS cleans its temp folder */ } }
  }

  return Object.freeze({
    accounts,
    pick,
    limitedUntil,
    freeAt,
    record,
    markLimited,
    handleLimit,
    track,
    query,
    refresh,
    snapshot,
    subscribe,
    envFor: (account, base) => envFor(accountOf(account) ?? account, base),
    close,
    get checking() { return !!refreshing; },
  });
}
