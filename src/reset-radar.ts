import { ResetSources, RetryLater } from './reset-sources.ts';
import type { Bulletin, FetchResult } from './reset-sources.ts';
import type { RadarCache } from './radar-cache.ts';

// All timestamps crossing the bridge are Unix milliseconds. Only the public
// source adapter creates these events, never the account or thread readers.
export type ResetEvent = {
  id: string; at: number; kind: 'regular' | 'banked' | 'unknown';
  observed: boolean; text: string; url: string | null; source: 'primary' | 'backup';
};
export type RadarView = {
  revision: number;
  loading: boolean; stale: boolean;
  source: ResetEvent['source'] | null; updatedAt: number | null;
  expiresAt?: number;
  cacheFailed?: boolean;
  scheduled: (ResetEvent & { deadline: number | null; conflict: boolean }) | null;
  announcement?: ResetEvent;
  watch: { text: string; url: string | null; expiresAt: number; chance: number | null } | null;
  history: ResetEvent[]; complete: boolean;
  stats: { count: number; averageMs: number | null; longestMs: number | null };
  error: string | null;
};

type Options = { now?: () => number; fetch?: typeof fetch; onChange?: () => void; cache?: RadarCache };
type RequestState = {
  due: number; failures: number; checked?: number; cacheable?: boolean;
  active?: { controller: AbortController; task: Promise<void> };
};

const minute = 60_000;
const fresh = (): RequestState => ({ due: 0, failures: 0 });
const requests = () => ({ status: fresh(), history: fresh(), forecast: fresh(), archive: fresh() });

function cancel(request: RequestState) {
  request.active?.controller.abort();
  request.active = undefined;
}

export function resetStatistics(rows: ResetEvent[]): RadarView['stats'] {
  const dates = rows.map(item => item.at).sort((a, b) => a - b);
  const count = dates.length;
  if (count < 2) return { count, averageMs: null, longestMs: null };
  let longestMs = 0;
  for (let i = 1; i < count; i++) longestMs = Math.max(longestMs, dates[i]! - dates[i - 1]!);
  return { count, averageMs: (dates[count - 1]! - dates[0]!) / (count - 1), longestMs };
}

// The same post can include a separate plan. Only executed history and
// latest_reset go into this list, never the scheduled status object.
function combine(...lists: ResetEvent[][]) {
  const events = new Map<string, ResetEvent>();
  const links = new Set<string>();
  for (const list of lists) for (const item of list) {
    if (events.has(item.id) || (item.source === 'backup' && item.url && links.has(item.url))) continue;
    events.set(item.id, item);
    if (item.url) links.add(item.url);
  }
  return [...events.values()].sort((a, b) => b.at - a.at);
}

// One per worker. A regular companion tick is sufficient to drive all four
// independent deadlines. No network call blocks a UI sample or presentation.
export class ResetRadar {
  readonly #now: () => number;
  readonly #sources: ResetSources;
  readonly #onChange?: () => void;
  readonly #cache?: RadarCache;
  #cacheFailed = false;
  #background = false;
  #lastSaved = -Infinity;
  #requests = requests();
  #started?: number;
  #primary?: Bulletin;
  #backup?: Bulletin;
  #records: ResetEvent[] = [];
  #archive: ResetEvent[] = [];
  #revision = 0;
  #cached?: RadarView;
  #expires = Infinity;

  constructor(options: Options = {}) {
    this.#now = options.now ?? Date.now;
    this.#sources = new ResetSources(options.fetch ?? fetch, this.#now);
    this.#onChange = options.onChange;
    this.#cache = options.cache;
  }

  // A warm start keeps the original check times. Reading a file does not
  // renew a deadline or prove an event happened.
  #startSession(now: number) {
    if (this.#started !== undefined) return;
    this.#started = now;
    const saved = this.#cache?.read(now);
    if (!saved) return;
    const { status, history } = this.#requests;
    if (saved.primary) {
      this.#primary = saved.primary.data;
      status.checked = saved.primary.checked;
      status.cacheable = true;
      status.due = status.checked + minute;
      this.#lastSaved = status.checked;
    }
    if (saved.history) {
      this.#records = saved.history.rows;
      history.checked = saved.history.checked;
      history.due = history.checked + minute;
    }
    this.#change();
  }

  // Supply the public snapshot in the installation task itself. No fetch
  // until the companion sees a chat or the Powertools navigation.
  initialView() {
    this.#startSession(this.#now());
    const data = this.view();
    if (data.updatedAt !== null || data.history.length) return data;
  }

  #save() {
    if (!this.#cache) return;
    const { status, history } = this.#requests;
    const primary = this.#primary && status.checked !== undefined && status.cacheable !== false
      ? { data: this.#primary, checked: status.checked } : undefined;
    const rows = history.checked !== undefined && history.cacheable !== false
      ? { rows: this.#records, checked: history.checked } : undefined;
    this.#cacheFailed = primary || rows ? !this.#cache.write({ primary, history: rows }) : !this.#cache.clear();
    if (!this.#cacheFailed) this.#lastSaved = this.#now();
  }

  #change() {
    this.#revision++;
    this.#cached = undefined;
    this.#onChange?.();
  }

  stop() {
    if (this.#started === undefined) return;
    for (const request of Object.values(this.#requests)) cancel(request);
    this.#sources.clear();
    this.#requests = requests();
    this.#primary = this.#backup = undefined;
    this.#started = undefined;
    this.#records = [];
    this.#archive = [];
    this.#change();
  }

  async settled() {
    while (Object.values(this.#requests).some(request => request.active)) {
      await Promise.all(Object.values(this.#requests).map(request => request.active?.task));
    }
  }

  #start<T>(request: RequestState, read: (signal: AbortSignal) => Promise<FetchResult<T>>, accept: (value: T) => void) {
    if (request.active || this.#now() < request.due) return;
    const controller = new AbortController();
    const { signal } = controller;
    const task = read(signal).then(({ value, delay, cacheable }) => {
      if (signal.aborted) return;
      request.failures = 0;
      request.checked = this.#now();
      request.due = request.checked + Math.max(minute, delay);
      const wasCacheable = request.cacheable;
      request.cacheable = cacheable;
      const prior = this.#primary;
      accept(value);
      // Checkpoint successful history reads. Avoid rewriting the whole
      // archive on each unchanged one-minute status response.
      if (this.#cache && (request === this.#requests.history ||
          (request === this.#requests.status && (wasCacheable !== cacheable ||
            request.checked - this.#lastSaved >= 15 * minute ||
            JSON.stringify(prior) !== JSON.stringify(this.#primary))))) this.#save();
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      const retry = error instanceof RetryLater ? error.delay : 0;
      const backoff = [1, 2, 5][Math.min(request.failures++, 2)]! * minute;
      request.due = this.#now() + Math.max(retry, backoff);
    }).finally(() => {
      if (signal.aborted) return;
      request.active = undefined;
      this.#change();
      this.tick(false, this.#background);
    });
    request.active = { controller, task };
    this.#change();
  }

  #hasFullHistory() {
    const { history } = this.#requests;
    if (history.checked === undefined) return false;
    return !this.#primary || (this.#records.length === this.#primary.total &&
      this.#records[0]?.id === this.#primary.latest?.id);
  }

  #clearArchive() {
    const { archive } = this.#requests;
    cancel(archive);
    archive.checked = undefined;
    this.#archive = [];
  }

  refresh() { this.tick(true); }

  tick(manual = false, background = false) {
    this.#background = background;
    const now = this.#now();
    this.#startSession(now);
    const { status, history, forecast, archive } = this.#requests;
    const ready = (request: RequestState) => !background || request.checked === undefined ||
      now - request.checked >= 2 * minute;
    if (ready(status)) this.#start(status, signal => this.#sources.status(signal), data => {
      this.#primary = data;
      cancel(forecast);
      this.#backup = undefined;
      if (this.#hasFullHistory()) this.#clearArchive();
      else cancel(archive);
    });
    if (manual || history.failures || !this.#hasFullHistory() || now - history.checked! >= 15 * minute) {
      this.#start(history, signal => this.#sources.history(signal, rows => {
        if (history.checked === undefined) this.#records = combine(rows);
      }), rows => {
        this.#records = combine(rows);
        if (this.#hasFullHistory()) this.#clearArchive();
      });
    }
    // A healthy "no announcement" or a history-only error cannot activate
    // the fallback. Keep trying the primary on its own retry schedule.
    if (status.active || !status.failures ||
        (status.failures < 2 && now - (status.checked ?? this.#started!) < 3 * minute)) return;
    if (ready(forecast)) this.#start(forecast, signal => this.#sources.forecast(signal), data => { this.#backup = data; });
    if (this.#backup && now < this.#backup.validUntil && !this.#hasFullHistory() &&
        (archive.checked === undefined || now - archive.checked >= 15 * minute)) {
      this.#start(archive, signal => this.#sources.archive(signal), rows => { this.#archive = rows; });
    }
  }

  view(): RadarView {
    const now = this.#now();
    if (this.#cached && now < this.#expires) return this.#cached;
    if (this.#cached) this.#revision++;
    const { status, history, forecast } = this.#requests;
    const current = this.#backup ?? this.#primary;
    const selected = this.#backup ? forecast : status;
    const updatedAt = selected.checked ?? null;
    const expires = this.#backup?.validUntil ??
      (updatedAt === null ? Infinity : Math.max(updatedAt + 3 * minute, status.due));
    const stale = selected.failures > 0 || now >= expires;
    const watch = current?.watch && now < current.watch.expiresAt ? current.watch : null;
    this.#expires = Math.min(stale ? Infinity : expires, watch?.expiresAt ?? Infinity);
    let scheduled = current?.scheduled ?? null;
    const prior = this.#primary?.scheduled;
    if (this.#backup && scheduled && prior && scheduled.id === prior.id &&
        scheduled.deadline !== null && prior.deadline !== null && scheduled.deadline !== prior.deadline) {
      scheduled = { ...scheduled, deadline: null, conflict: true };
    }
    const hasHistory = this.#hasFullHistory();
    const complete = hasHistory && !history.failures;
    const confirmed = this.#backup?.latest;
    const records = combine(this.#primary?.latest ? [this.#primary.latest] : [], this.#records,
      hasHistory ? [] : this.#archive, !hasHistory && confirmed ? [confirmed] : []);
    // A fresh fallback announcement can arrive before the next successful
    // primary sync. Show its evidence without modifying a complete archive.
    const announcement = confirmed && !records.some(item => item.id === confirmed.id ||
      (confirmed.url && item.url === confirmed.url)) ? confirmed : undefined;
    const error = stale ? '公共消息暂时无法核实' :
      history.failures ? '历史同步未完成' : null;
    this.#cached = {
      revision: this.#revision,
      expiresAt: Number.isFinite(expires) ? expires : undefined, cacheFailed: this.#cacheFailed,
      loading: Object.values(this.#requests).some(request => request.active !== undefined),
      source: this.#backup ? 'backup' : this.#primary ? 'primary' : null, updatedAt, stale, error,
      scheduled, watch, announcement, history: records, complete, stats: resetStatistics(records),
    };
    return this.#cached;
  }
}
