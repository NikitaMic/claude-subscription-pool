import type { UsageSnapshot } from './index.js';

/** `<claude-usage src="/api/claude-usage">`: every subscription's usage windows. */
export class ClaudeUsageElement extends HTMLElement {
  src: string;
  /** The snapshot shown. Set it yourself when there's no `src`. */
  data: UsageSnapshot | null;
  /** Asks Claude for fresh readings (POST to `src`), or fires `claude-usage-refresh` without one. */
  refresh(): Promise<void>;
}

declare global {
  interface HTMLElementTagNameMap {
    'claude-usage': ClaudeUsageElement;
  }
  interface HTMLElementEventMap {
    'claude-usage-change': CustomEvent<UsageSnapshot | null>;
    'claude-usage-refresh': CustomEvent<void>;
  }
}
