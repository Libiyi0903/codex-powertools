import type { RadarView, ResetEvent } from '../../contracts/reset-radar.ts';

const primary = 'https://codex-resets.com/api/v1/';
const backup = 'https://resetbeacon.com/api/';
export type Bulletin = Pick<RadarView, 'scheduled' | 'watch'> & {
  latest: ResetEvent | null; total: number | null; validUntil: number;
};
export type FetchResult<T> = { value: T; delay: number; cacheable: boolean };
type Row = Record<string, unknown>;

function requireField(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid radar response');
}

function row(value: unknown): Row {
  requireField(value && typeof value === 'object' && !Array.isArray(value));
  return value as Row;
}

function instant(value: unknown) {
  requireField(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value));
  const at = Date.parse(value);
  requireField(Number.isFinite(at));
  return at;
}

function summary(value: unknown) {
  requireField(typeof value === 'string');
  return value.trim().replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 2400);
}

function identifier(value: unknown) {
  requireField(typeof value === 'string' && /^[\w-]{1,64}$/.test(value));
  return value;
}

// Rebuild a canonical source link. Never forward server-supplied navigation,
// search params, HTML or author handles to the app as trusted markup/URLs.
function postUrl(value: unknown): string | null {
  const id = typeof value === 'string' &&
    /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/thsottiaux\/status\/(\d{1,24})\/?(?:[?#].*)?$/i.exec(value)?.[1];
  return id ? 'https://x.com/thsottiaux/status/' + id : null;
}

function event(item: Row, now: number): ResetEvent {
  const source = row(item.source);
  requireField(source.type === 'observed' || source.type === 'x_post');
  requireField(item.reset_type === 'regular' || item.reset_type === 'banked');
  const id = identifier(item.id);
  const url = postUrl(source.url);
  const at = instant(item.announced_at);
  requireField(at <= now + 60_000);
  return {
    id, at, kind: item.reset_type, observed: source.type === 'observed',
    text: summary(item.text), url: source.type === 'observed' || url?.endsWith('/' + id) ? url : null,
    source: 'primary',
  };
}

const isPlan = (item: Row) => item.status === 'scheduled' || 'scheduled_for' in item;

function status(raw: Row, now: number): Bulletin {
  const data = row(raw.data), total = row(data.stats).total;
  requireField(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0);
  const executed = data.latest_reset === null ? null : row(data.latest_reset);
  requireField(!executed || !isPlan(executed));
  const latest = executed && event(executed, now);
  requireField((total > 0) === !!latest);
  const plan = data.scheduled_reset === null ? null : row(data.scheduled_reset);
  const watch = data.active_watch === null ? null : row(data.active_watch);
  const chance = watch?.reset_chance_percent;
  if (plan) requireField(plan.status === 'scheduled');
  return {
    latest, total, validUntil: Infinity,
    scheduled: plan ? { ...event(plan, now), conflict: false,
      deadline: plan.scheduled_for === null ? null : instant(plan.scheduled_for) } : null,
    watch: watch ? {
      text: summary(watch.text), url: postUrl(row(watch.source).url), expiresAt: instant(watch.expires_at),
      chance: typeof chance === 'number' && Number.isInteger(chance) && chance >= 0 && chance <= 100 ? chance : null,
    } : null,
  };
}

function forecast(raw: Row, now: number): Bulletin {
  const answer = row(raw.answer), state = answer.state;
  const validUntil = instant(raw.validUntil);
  const calculatedAt = instant(raw.calculatedAt);
  requireField(raw.staleSince == null && validUntil > now && calculatedAt <= now + 60_000 && calculatedAt < validUntil);
  const result: Bulletin = { scheduled: null, watch: null, latest: null, total: null, validUntil };
  if (state === 'forecast') return result;
  requireField(state === 'scheduled' || state === 'announced' || state === 'possible' ||
    state === 'confirmed' || state === 'banked');
  const why = answer.why == null ? undefined : row(answer.why);
  const url = postUrl(why?.sourceUrl);
  const posts = Array.isArray(answer.posts) ? answer.posts.map(row) : [];
  const post = url ? posts.find(p => postUrl(p.sourceUrl) === url) : posts[0];
  const text = summary(why?.quote || post?.quote || answer.headline);
  const link = url ?? postUrl(post?.sourceUrl);
  if (state === 'possible') {
    result.watch = { text, url: link, chance: null, expiresAt: validUntil };
    return result;
  }
  // A calculation time is not the time of a source post.
  requireField(post && link);
  const evidence: ResetEvent = {
    id: identifier(link.split('/').at(-1)), at: instant(post.publishedAt),
    kind: state === 'banked' ? 'banked' : 'unknown', observed: false, text, url: link, source: 'backup',
  };
  requireField(evidence.at <= now + 60_000);
  if (state === 'confirmed' || state === 'banked') result.latest = evidence;
  else result.scheduled = { ...evidence, deadline: answer.deadline == null ? null : instant(answer.deadline), conflict: false };
  return result;
}

function archive(raw: Row, now: number): ResetEvent[] {
  requireField(Array.isArray(raw.items) && raw.items.length <= 5000);
  const events: ResetEvent[] = [];
  for (const value of raw.items) {
    const item = row(value);
    // A scheduled/intent item can also have status "completed" and link
    // to the real action via fulfilledBy. Counting both doubles the event.
    if (item.eventKind !== 'completed' || item.status !== 'completed' || item.supersededBy) continue;
    const source = Array.isArray(item.sources) && item.sources.length ? row(item.sources[0]) : null;
    const url = postUrl(source?.url);
    const at = instant(item.announcedAt);
    requireField(at <= now + 60_000);
    events.push({
      id: identifier(url?.split('/').at(-1) ?? item.id), at,
      kind: item.kind === 'banked' ? 'banked' : item.kind === 'special_global' ? 'regular' : 'unknown',
      text: summary(item.operativeSentence || item.summaryFull || item.summary), url, observed: false, source: 'backup',
    });
  }
  return events;
}

export class RetryLater extends Error {
  readonly delay: number;
  constructor(value: string | null, now: number) {
    super('Radar rate limited');
    const delay = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? '') - now;
    this.delay = Number.isFinite(delay) ? Math.max(0, delay) : 0;
  }
}

function cacheDelay(headers: Headers) {
  const control = headers.get('cache-control') ?? '';
  // The companion is one shared cache for all open windows.
  const seconds = /(?:^|,\s*)s-maxage=(\d+)/i.exec(control)?.[1] ??
    /(?:^|,\s*)max-age=(\d+)/i.exec(control)?.[1];
  const remaining = (Number(seconds) - Number(headers.get('age'))) * 1000;
  return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
}

async function readJson(response: Response) {
  const limit = 1024 * 1024;
  const reader = response.body?.getReader();
  requireField(reader);
  try {
    requireField(!(Number(response.headers.get('content-length')) > limit));
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let json = '', bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      requireField(bytes <= limit);
      json += decoder.decode(value, { stream: true });
    }
    return row(JSON.parse(json + decoder.decode()));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// All targets are constants apart from the API's validated opaque cursor.
// No host, thread, account, authentication or location inputs are accepted.
export class ResetSources {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #cache = new Map<string, { etag: string; raw: Row }>();

  constructor(request: typeof fetch, now: () => number) {
    this.#fetch = request;
    this.#now = now;
  }

  clear() { this.#cache.clear(); }

  async #get<T>(url: string, signal: AbortSignal, parse: (raw: Row) => T): Promise<FetchResult<T>> {
    const prior = this.#cache.get(url);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const response = await this.#fetch(url, {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: timeout,
      headers: prior ? { 'If-None-Match': prior.etag } : {},
    });
    timeout.throwIfAborted();
    const delay = cacheDelay(response.headers);
    const cacheable = !/no-store/i.test(response.headers.get('cache-control') ?? '');
    if (!cacheable) this.#cache.delete(url);
    if (response.status === 304 && prior) return { value: parse(prior.raw), delay, cacheable };
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) throw new RetryLater(response.headers.get('retry-after'), this.#now());
      throw new Error('Radar source unavailable');
    }
    const raw = await readJson(response);
    timeout.throwIfAborted();
    if (url === primary + 'status') {
      const age = this.#now() - instant(row(raw.meta).generated_at);
      requireField(age >= -60_000 && age < 180_000);
    }
    const value = parse(raw);
    const etag = response.headers.get('etag');
    this.#cache.delete(url);
    if (etag && etag.length <= 256 && cacheable) {
      if (this.#cache.size >= 24) this.#cache.delete(this.#cache.keys().next().value!);
      this.#cache.set(url, { etag, raw });
    }
    return { value, delay, cacheable };
  }

  status(signal: AbortSignal) {
    return this.#get(primary + 'status', signal, raw => status(raw, this.#now()));
  }

  forecast(signal: AbortSignal) {
    return this.#get(backup + 'forecast', signal, raw => forecast(raw, this.#now()));
  }

  archive(signal: AbortSignal) {
    return this.#get(backup + 'history', signal, raw => archive(raw, this.#now()));
  }

  async history(signal: AbortSignal, partial: (rows: ResetEvent[]) => void): Promise<FetchResult<ResetEvent[]>> {
    const seen = new Set<string>(), rows: ResetEvent[] = [];
    let cursor = '', delay = 0, cacheable = true;
    try {
      for (;;) {
        const url = primary + 'resets?limit=100' + (cursor ? '&cursor=' + cursor : '');
        const page = await this.#get(url, signal, raw => {
          requireField(Array.isArray(raw.data) && raw.data.length <= 100);
          const pagination = row(raw.pagination);
          requireField(typeof pagination.has_more === 'boolean');
          const records = raw.data.map(row).filter(item => !isPlan(item)).map(item => event(item, this.#now()));
          return { records, pagination };
        });
        signal.throwIfAborted();
        delay = Math.max(delay, page.delay);
        cacheable &&= page.cacheable;
        rows.push(...page.value.records);
        const { has_more, next_cursor } = page.value.pagination;
        if (!has_more) return { value: rows, delay, cacheable };
        requireField(typeof next_cursor === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(next_cursor) &&
          !seen.has(next_cursor) && seen.size < 49);
        seen.add(next_cursor);
        cursor = next_cursor;
      }
    } catch (error) {
      if (!signal.aborted && rows.length) partial(rows);
      throw error;
    }
  }
}
