import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

// ---------- accounts ----------

/** An account as you configure it: a subscription token (`claude setup-token`) or an API key. */
export type AccountConfig =
  | string
  | { token: string; apiKey?: never; id?: string; label?: string }
  | { apiKey: string; token?: never; id?: string; label?: string }
  | Account;

/** An account of a pool. Its credential is not enumerable: logging or serializing it doesn't print it. */
export interface Account {
  readonly id: string;
  readonly label: string;
  readonly kind: 'subscription' | 'apiKey';
  readonly credentials: Readonly<{ CLAUDE_CODE_OAUTH_TOKEN: string } | { ANTHROPIC_API_KEY: string }>;
}

export interface AccountsFromEnvOptions {
  /** When to add ANTHROPIC_API_KEY: only without tokens (default), always as the last resort, or never. */
  apiKey?: 'fallback' | 'last' | 'never';
}

/** CLAUDE_CODE_OAUTH_TOKEN, _2, _3 … (in order of their number) and CLAUDE_CODE_OAUTH_TOKEN_<n>_LABEL. */
export function accountsFromEnv(env?: Record<string, string | undefined>, options?: AccountsFromEnvOptions): AccountConfig[];
export function normalizeAccounts(configs: readonly (AccountConfig | null | undefined)[]): Account[];
/** `base` (process.env by default) without any credential variable, plus this account's one credential. */
export function envFor(account: Account, base?: Record<string, string | undefined>): Record<string, string>;

// ---------- persistence ----------

/** What a pool persists: account ids, usage readings and limit stops. Never credentials. */
export interface PoolState {
  version: 1;
  accounts: Record<string, {
    windows: Record<string, { utilization: number; resetsAt: number | null; status: string | null; at: number }>;
    stops: Record<string, { until: number; soft: boolean; at: number }>;
  }>;
}

/** Where a pool keeps its state. Both methods are synchronous. */
export interface Store {
  load(): PoolState | unknown | undefined;
  save(state: PoolState): void;
}

/** A JSON file, written atomically with mode 0600. One process per file. */
export function fileStore(path: string): Store;

// ---------- limits ----------

/** A limit Anthropic reported: the window (`''` when unknown) and its reset time in ms, when known. */
export interface Limit {
  kind: string;
  until: number | null;
}

/** Tracks one SDK run: feed it every message. */
export interface RunTracker {
  readonly account: Account;
  readonly model: string | null | undefined;
  readonly sessionId: string | null;
  readonly result: SDKMessage | null;
  /** The run ended with a successful result. */
  readonly succeeded: boolean;
  /** The limit that stopped the run, or null. Read it after the stream ends. */
  readonly limit: Limit | null;
  /** The credential error that stopped the run ('authentication_failed', …), or null. */
  readonly accountError: string | null;
  /** Records rate-limit events. True when the message is Claude Code's notice of a limit or refused credential. */
  observe(message: SDKMessage): boolean;
}

export interface Decision {
  /** An account that can take the run now, or null. */
  next: Account | null;
  /** When (ms) some account can take a run of this model; now when `next` is set; null without accounts. */
  retryAt: number | null;
}

export interface SwitchEvent {
  from: Account;
  to: Account;
  reason: 'limit' | 'account';
  limit: Limit | null;
  sessionId: string | null;
}

export interface QueryParams {
  prompt: string | AsyncIterable<SDKUserMessage>;
  /** The SDK's options. `env` is the base environment (process.env by default); credentials in it are replaced. */
  options?: Options;
  /** The model limits are judged for; defaults to `options.model`, then the pool's `defaultModel`. */
  model?: string | null;
  /** What the next account is told when it resumes the session. */
  continuePrompt?: string;
  onSwitch?: (event: SwitchEvent) => void | Promise<void>;
}

// ---------- usage view ----------

export interface WindowUsage {
  /** 'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'overage', … */
  id: string;
  label: string;
  /** 0–100; 0 once the window has reset. */
  percent: number;
  resetsAt: string | null;
  status: 'allowed' | 'allowed_warning' | 'rejected' | (string & {}) | null;
  /** The reset time has passed since this reading. */
  reset: boolean;
  readAt: string;
}

export interface AccountUsage {
  id: string;
  label: string;
  kind: 'subscription' | 'apiKey';
  /** The account a run of the pool's `defaultModel` takes now. */
  inUse: boolean;
  /** `extra_usage`: a limit is reached, but extra usage pays for runs. */
  state: 'available' | 'extra_usage' | 'limited';
  limitedUntil: string | null;
  readAt: string | null;
  error: { code: 'account' | 'no_data' | 'timeout' | 'failed'; message: string } | null;
  windows: WindowUsage[];
}

export interface UsageSnapshot {
  /** A usage check is running. */
  checking: boolean;
  /** The newest reading of any account. */
  updatedAt: string | null;
  accounts: AccountUsage[];
}

// ---------- the pool ----------

export interface PoolOptions {
  accounts?: readonly (AccountConfig | null | undefined)[];
  /** Keeps readings and stops across restarts. Default: none (in memory). */
  store?: Store | null;
  /** The model `snapshot()` and `pick()` judge limits for when given none. Default: null (every limit counts). */
  defaultModel?: string | null;
  /** The Claude Agent SDK module, or a function that returns it. Default: import('@anthropic-ai/claude-agent-sdk'). */
  sdk?: { query: (...args: any[]) => AsyncIterable<any> } | (() => unknown) | null;
  /** The least time between two usage checks, unless forced. Default 30 s. */
  refreshIntervalMs?: number;
  /** Model of the usage check's request. Default 'haiku'. */
  probeModel?: string;
  /** Default 60 s. */
  probeTimeoutMs?: number;
  /** Working and config directory of usage checks; give one only you can open. Default: a private folder in the OS temp dir. */
  probeDir?: string;
  /** Base environment of usage checks. Default: process.env. */
  probeEnv?: Record<string, string | undefined>;
  /** How long an account sits out a limit its windows don't show. Default 10 minutes. */
  slowdownMs?: number;
  /** How long an account sits out a limit with no reset time and no answer from its check. Default 1 hour. */
  unknownLimitMs?: number;
  /** How long an account whose credential was refused sits out. Default 1 hour. */
  accountErrorMs?: number;
  now?: () => number;
  /** Store, listener and usage-check errors. Default: one console warning per message. */
  onError?: (error: unknown) => void;
}

export interface Pool {
  readonly accounts: readonly Account[];
  /** A usage check is running. */
  readonly checking: boolean;
  /** The first account free for this model; else one on extra usage; else the one that frees up first. */
  pick(model?: string | null, options?: { exclude?: Iterable<string | Account> }): Account | null;
  /** Until when (ms) the account is stopped for this model, or null. */
  limitedUntil(account: string | Account, model?: string | null): number | null;
  /** When (ms) some account can run this model: now when one can; null without accounts. */
  freeAt(model?: string | null): number | null;
  /** Records a `rate_limit_info` for an account. True when it held a usage window. */
  record(account: string | Account, info: unknown): boolean;
  /** Stops an account yourself. `kind` scopes it like a window ('seven_day_opus' stops only Opus). */
  markLimited(account: string | Account, options: { until: number | Date | string; kind?: string; soft?: boolean }): void;
  /** After a run hit a limit: stops that account until the limit's reset (checking its plan when unknown). */
  handleLimit(account: string | Account, options?: { model?: string | null; limit?: Limit | null; signal?: AbortSignal }): Promise<Decision>;
  track(account: string | Account, options?: { model?: string | null }): RunTracker;
  /** `query()` of the SDK on the pool: at a limit, the run continues on the next free account. */
  query(params: QueryParams): AsyncGenerator<SDKMessage, void>;
  /** Asks every subscription for its current windows (one tiny request each). */
  refresh(options?: { force?: boolean; signal?: AbortSignal }): Promise<UsageSnapshot>;
  snapshot(): UsageSnapshot;
  /** Called with a snapshot after changes, at most once per tick. Returns an unsubscribe function. */
  subscribe(listener: (snapshot: UsageSnapshot) => void): () => void;
  envFor(account: string | Account, base?: Record<string, string | undefined>): Record<string, string>;
  /** Ends running usage checks. */
  close(): Promise<void>;
}

export function createPool(options?: PoolOptions): Pool;

export const DEFAULT_CONTINUE_PROMPT: string;

export class UsageLimitError extends Error {
  readonly code: 'USAGE_LIMIT';
  /** 'account' when the last account tried refused the credential. Either way, `retryAt` is now when another
   * account is free but the run's streamed input can't move to it (`persistSession: false`). */
  readonly reason: 'limit' | 'account';
  readonly accountId: string | null;
  readonly limit: Limit | null;
  /** When (ms) some account frees up. */
  readonly retryAt: number | null;
  /** The session to resume later, if the run had one. */
  readonly sessionId: string | null;
}

export class NoAccountsError extends Error {
  readonly code: 'NO_ACCOUNTS';
}

// ---------- HTTP ----------

/** GET: the snapshot. POST: starts a usage check, answers 202 at once (403 when a browser marks it as from another site). No access control of its own. */
export function usageHandler(pool: Pool, options?: { refresh?: boolean }): (req: IncomingMessage, res: ServerResponse) => void;

// ---------- reading SDK messages ----------

export const MODEL_FAMILIES: readonly string[];
export function readWindows(info: unknown): Record<string, { utilization: number; resetsAt: number | null; status: string | null }>;
export function limitsReached(info: unknown): Array<{ kind: string; until: number; soft: boolean }>;
export function windowsClear(info: unknown): string[];
export function requestAllowed(info: unknown): boolean;
export function detectLimit(message: unknown): Limit | null;
export function detectAccountError(message: unknown): string | null;
export function modelFamily(model: string | null | undefined): string | null;
export function appliesTo(kind: string, model: string | null | undefined): boolean;
export function windowLabel(id: string): string;
export function compareWindows(a: string, b: string): number;
