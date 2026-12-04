// <claude-usage>: every Claude subscription's usage windows (5-hour, weekly …) from a pool snapshot.
// A browser file with no imports: serve it as it is, or bundle it.
//
//   <script type="module" src="/claude-usage.js"></script>
//   <claude-usage src="/api/claude-usage"></claude-usage>
//
// Attributes: src (the usageHandler endpoint), compact (one line per account: 5-hour and weekly),
// poll (seconds between reloads, default 60, 0 for never), stale-after (minutes after which opening
// the view asks Claude for fresh readings, default 10, 0 for never), no-refresh (hides the button).
// Without src, set `element.data = snapshot` yourself; the button then fires `claude-usage-refresh`.
// Every new snapshot fires `claude-usage-change`. Style it with the --claude-usage-* properties below
// and ::part(account | row | bar | button | compact); text color and font come from the page.

const STYLE = `
:host { display: block; color: inherit; font: inherit; line-height: 1.35;
  --low: var(--claude-usage-low, #2f9e5b); --mid: var(--claude-usage-mid, #c98a1b); --high: var(--claude-usage-high, #d9534a);
  --track: var(--claude-usage-track, color-mix(in srgb, currentColor 13%, transparent));
  --muted: var(--claude-usage-muted, color-mix(in srgb, currentColor 62%, transparent));
  --bar: var(--claude-usage-bar-height, 6px); }
:host([hidden]) { display: none; }
.account + .account { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--track); }
.head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.name { font-weight: 600; }
.tag { font-size: .72em; font-weight: 600; letter-spacing: .02em; padding: 2px 8px; border-radius: 999px;
  color: var(--tone); background: color-mix(in srgb, var(--tone) 14%, transparent); }
.use { --tone: var(--low); } .out { --tone: var(--high); } .extra { --tone: var(--mid); } .key { --tone: var(--muted); }
.row + .row { margin-top: 12px; }
.line { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; font-size: .9em; }
.value { font-variant-numeric: tabular-nums; font-weight: 600; }
.bar { height: var(--bar); margin-top: 6px; border-radius: calc(var(--bar) / 2); background: var(--track); overflow: hidden; }
.bar > i { display: block; height: 100%; min-width: 2px; border-radius: inherit; background: var(--level); transition: width .4s ease; }
.low { --level: var(--low); } .mid { --level: var(--mid); } .high { --level: var(--high); }
.row.high .value { color: var(--high); }
.reset, .note, .empty { font-size: .78em; color: var(--muted); }
.reset { margin-top: 4px; }
.error { font-size: .8em; color: var(--high); margin: 10px 0 0; }
.foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 18px; }
button { font: inherit; font-size: .82em; color: inherit; background: transparent; border: 1px solid var(--track);
  border-radius: 7px; padding: 5px 12px; cursor: pointer; }
button:hover:not(:disabled) { background: var(--track); }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible { outline: 2px solid var(--low); outline-offset: 2px; }
.compact { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; font-size: .88em; }
.compact .acct { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.compact small { color: var(--muted); font-size: .85em; }
.compact b { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--level, inherit); }
.compact b.low { color: inherit; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); }
.dot.idle { --tone: var(--track); }
`;

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
const level = (percent) => (percent >= 80 ? 'high' : percent >= 50 ? 'mid' : 'low');
const number = (value, fallback) => (value === null || value === '' || !Number.isFinite(Number(value)) ? fallback : Number(value));

function at(iso) {
  const time = new Date(iso);
  /** @type {Intl.DateTimeFormatOptions} */
  const options = { hour: '2-digit', minute: '2-digit' };
  if (time.getTime() - Date.now() > 864e5) options.weekday = 'short';
  return time.toLocaleString(undefined, options);
}

function ago(iso) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 6e4);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

// The snapshot as of now: a window whose reset has passed is empty, a stop that ended is over. Percent
// goes into markup and styles unescaped, so it is made a whole number from 0 to 100 here.
function current(account) {
  const now = Date.now();
  const windows = account.windows.map((w) => (w.reset || (w.resetsAt && Date.parse(w.resetsAt) <= now)
    ? { ...w, percent: 0, reset: true, status: null }
    : { ...w, percent: Math.min(100, Math.max(0, Math.round(number(w.percent, 0)))) }));
  const limited = account.state === 'limited' && (!account.limitedUntil || Date.parse(account.limitedUntil) > now);
  return { ...account, windows, state: limited ? 'limited' : account.state === 'limited' ? 'available' : account.state };
}

function tags(account) {
  const out = [];
  if (account.state === 'limited') out.push(`<span class="tag out">${account.limitedUntil ? `Back at ${esc(at(account.limitedUntil))}` : 'Limited'}</span>`);
  else if (account.state === 'extra_usage') out.push('<span class="tag extra">Extra usage</span>');
  if (account.inUse) out.push('<span class="tag use">In use</span>');
  if (account.kind === 'apiKey') out.push('<span class="tag key">No plan limits</span>');
  return out.join('');
}

function row(w) {
  const note = !w.resetsAt ? '' : w.reset ? `Reset at ${at(w.resetsAt)}` : `${w.status === 'rejected' ? 'Limit reached · resets' : 'Resets'} ${at(w.resetsAt)}`;
  return `<div class="row ${level(w.percent)}" part="row" role="meter" aria-label="${esc(w.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${w.percent}">
    <div class="line"><span>${esc(w.label)}</span><span class="value">${w.reset ? '—' : `${w.percent}%`}</span></div>
    <div class="bar" part="bar"><i style="width:${w.percent}%"></i></div>
    ${note ? `<div class="reset">${esc(note)}</div>` : ''}
  </div>`;
}

export class ClaudeUsageElement extends HTMLElement {
  static observedAttributes = ['src', 'compact', 'poll', 'stale-after', 'no-refresh'];
  #data = null;
  #failed = false;
  #timer = null;
  #autoAt = 0;
  #loads = 0;
  #onVisible = () => { if (document.visibilityState === 'visible') this.#load({ auto: true }); };

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `<style>${STYLE}</style><div id="root"></div>`;
    this.shadowRoot.addEventListener('click', (event) => { if (/** @type {Element} */ (event.target).closest('button')) this.refresh(); });
  }

  connectedCallback() {
    document.addEventListener('visibilitychange', this.#onVisible);
    this.#render();
    if (this.src) this.#load({ auto: true });
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this.#onVisible);
    clearTimeout(this.#timer);
  }

  attributeChangedCallback(name, before, after) {
    if (!this.isConnected || before === after) return;
    if (name === 'src') this.#load({ auto: true });
    else if (name === 'poll') this.#schedule();
    else this.#render();
  }

  get src() { return this.getAttribute('src') || ''; }
  set src(value) { this.setAttribute('src', value); }

  /** The snapshot shown. Set it yourself when there's no `src`. */
  get data() { return this.#data; }
  set data(snapshot) {
    this.#data = snapshot ?? null;
    this.#render();
    this.dispatchEvent(new CustomEvent('claude-usage-change', { detail: this.#data }));
  }

  /** Asks Claude for fresh readings (POST to `src`), or fires `claude-usage-refresh` without one. */
  async refresh() {
    if (!this.src) { this.dispatchEvent(new CustomEvent('claude-usage-refresh', { bubbles: true, composed: true })); return; }
    if (this.#data?.checking) return;
    await this.#load({ method: 'POST' });
  }

  async #load({ method = 'GET', auto = false } = {}) {
    if (!this.src) return;
    clearTimeout(this.#timer);
    const load = ++this.#loads;
    let data, failed = false;
    try {
      const response = await fetch(this.src, { method, headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    } catch {
      failed = true;
    }
    // A later load started meanwhile (a poll and the button, say): its answer is newer, and it schedules the next.
    if (load !== this.#loads) return;
    this.#failed = failed;
    if (failed) this.#render();
    else this.data = data;
    if (auto && this.#stale()) { this.#autoAt = Date.now(); return this.#load({ method: 'POST' }); }
    this.#schedule();
  }

  // Readings age as the plans are used elsewhere: opening the view asks again when one is old or a
  // window has reset since, at most once per `stale-after`.
  #stale() {
    const minutes = number(this.getAttribute('stale-after'), 10);
    const plans = (this.#data?.accounts ?? []).filter((a) => a.kind === 'subscription');
    if (!(minutes > 0) || !plans.length || this.#data.checking || Date.now() - this.#autoAt < minutes * 6e4) return false;
    return plans.some((a) => !a.readAt || Date.now() - Date.parse(a.readAt) > minutes * 6e4
      || a.windows.some((w) => w.resetsAt && Date.parse(w.resetsAt) <= Date.now()));
  }

  #schedule() {
    clearTimeout(this.#timer);
    const poll = number(this.getAttribute('poll'), 60); // 0 or less: never; else at least a second apart
    const seconds = this.#data?.checking ? 2 : poll > 0 ? Math.max(poll, 1) : 0;
    if (!this.src || !seconds || !this.isConnected) return;
    this.#timer = setTimeout(() => (document.visibilityState === 'hidden' ? this.#schedule() : this.#load()), seconds * 1000);
  }

  #render() {
    const root = this.shadowRoot.getElementById('root');
    const accounts = (this.#data?.accounts ?? []).map(current);
    if (this.hasAttribute('compact')) { root.innerHTML = this.#compact(accounts); return; }
    const plans = accounts.some((a) => a.kind === 'subscription');
    const note = this.#data?.checking ? 'Checking with Claude…'
      : this.#failed ? 'Could not load usage.'
      : !this.#data ? 'Loading…'
      : !accounts.length ? 'No Claude account is set up.'
      : this.#data.updatedAt ? `Updated ${ago(this.#data.updatedAt)}` : plans ? 'No reading yet.' : '';
    root.innerHTML = `${accounts.map((a) => `<section class="account" part="account">
        <div class="head"><span class="name">${esc(a.label)}</span>${tags(a)}</div>
        ${a.windows.map(row).join('') || (a.kind === 'subscription' ? '<div class="empty">No reading yet.</div>' : '')}
        ${a.error ? `<p class="error">${esc(a.error.message)}</p>` : ''}
      </section>`).join('')}
      <div class="foot"><span class="note">${esc(note)}</span>${plans && !this.hasAttribute('no-refresh')
        ? `<button type="button" part="button" ${this.#data?.checking ? 'disabled' : ''}>Refresh</button>` : ''}</div>`;
  }

  #compact(accounts) {
    if (!accounts.length) return `<span class="compact note">${this.#failed ? 'Usage unavailable' : ''}</span>`;
    return `<span class="compact" part="compact">${accounts.map((a) => {
      const pick = (id) => a.windows.find((w) => w.id === id);
      const shown = [['5h', pick('five_hour')], ['7d', pick('seven_day')]].filter(([, w]) => w);
      const tone = a.state === 'limited' ? 'out' : a.state === 'extra_usage' ? 'extra' : a.inUse ? 'use' : 'idle';
      const title = [`${a.label}${a.inUse ? ' (in use)' : ''}`,
        ...(a.state === 'limited' ? [a.limitedUntil ? `Limited until ${at(a.limitedUntil)}` : 'Limited'] : []),
        ...a.windows.map((w) => `${w.label}: ${w.reset ? 'reset' : `${w.percent}%`}${w.resetsAt && !w.reset ? ` · resets ${at(w.resetsAt)}` : ''}`)].join('\n');
      return `<span class="acct" title="${esc(title)}"><span class="dot ${tone}"></span><span>${esc(a.label)}</span>${shown.length
        ? shown.map(([name, w]) => `<small>${name}</small><b class="${level(w.percent)}">${w.reset ? '0' : w.percent}%</b>`).join('')
        : '<small>–</small>'}</span>`;
    }).join('')}</span>`;
  }
}

if (!customElements.get('claude-usage')) customElements.define('claude-usage', ClaudeUsageElement);
