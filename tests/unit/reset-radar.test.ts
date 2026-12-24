import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { radarCache } from '../../src/adapters/reset-radar/radar-cache.ts';
import { ResetRadar, resetStatistics } from '../../src/backend/reset-radar/radar-controller.ts';
import { ResetSources } from '../../src/adapters/reset-radar/radar-sources.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const start = Date.UTC(2026, 11, 19, 12);
const minute = 60_000, day = 1440 * minute;
const statusURL = 'https://codex-resets.com/api/v1/status';
const historyURL = 'https://codex-resets.com/api/v1/resets?limit=100';
const forecastURL = 'https://resetbeacon.com/api/forecast';
const archiveURL = 'https://resetbeacon.com/api/history';
const iso = (ms: number) => new Date(ms).toISOString();
const link = (id: string) => 'https://x.com/thsottiaux/status/' + id;
const entry = (id: string, days: number, kind = 'regular') => ({
  id, reset_type: kind, announced_at: iso(start - days * day), text: 'public post ' + id,
  source: { type: 'x_post', author: 'thsottiaux', url: link(id) },
});
const recent = entry('888', 7), previous = entry('777', 14, 'banked');
const plan = { ...entry('999', 1), status: 'scheduled', scheduled_for: iso(start + minute) };
const status = (now: number, overrides = {}) => ({
  data: { latest_reset: recent, stats: { total: 2 }, scheduled_reset: plan, active_watch: null, ...overrides },
  meta: { generated_at: iso(now) },
});
const page = (data: unknown[] = [recent, previous], next: string | null = null) => ({
  data, pagination: { has_more: next !== null, next_cursor: next },
});
const fallback = (now: number, deadline = plan.scheduled_for) => ({
  calculatedAt: iso(now), validUntil: iso(now + 5 * minute), staleSince: null,
  answer: {
    state: 'scheduled', deadline, why: { sourceUrl: link('999'), quote: 'announcement' },
    posts: [{ postId: '999', sourceUrl: link('999'), publishedAt: plan.announced_at }],
  },
});
const unavailable = () => new Response(null, { status: 503 });

function fixture(read: (url: string, now: number) => Response | Promise<Response>) {
  let now = start, changes = 0;
  const calls: { url: string; init?: RequestInit }[] = [];
  const radar = new ResetRadar({
    now: () => now, onChange: () => { changes++; },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return read(String(url), now);
    },
  });
  return {
    radar, calls, changes: () => changes,
    async run(after = 0) {
      now += after;
      radar.tick();
      await radar.settled();
      return radar.view();
    },
    advance(ms: number) { now += ms; },
    count(url: string) { return calls.filter(call => call.url === url).length; },
  };
}

test('automatic sync coalesces reads, sends no account data and drops conditional headers after stop', async () => {
  let first = true;
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (!first) return new Response(null, { status: 304 });
    first = false;
    return Response.json(status(now), { headers: { ETag: '"status-v1"', 'Cache-Control': 'max-age=14400, s-maxage=90' } });
  });
  const { radar } = f;
  const initialRevision = radar.view().revision;
  assert.equal(f.calls.length, 0);
  radar.tick();
  assert.equal(f.calls.length, 2);
  for (let i = 0; i < 20; i++) radar.refresh();
  assert.equal(radar.view().loading, true);
  assert.ok(radar.view().revision > initialRevision);
  const initial = await f.run();
  assert.equal(initial.loading, false);
  assert.equal(initial.complete, true);
  assert.equal(initial.stats.count, 2);
  assert.equal(initial.scheduled?.id, '999');
  assert.deepEqual(f.calls.map(c => c.url), [statusURL, historyURL]);
  assert.equal(await f.run(89_999), initial);
  const cached = await f.run(1);
  assert.equal(cached.updatedAt, start + 90_000);
  assert.deepEqual(cached.scheduled, initial.scheduled);
  assert.deepEqual(cached.history, initial.history);
  assert.equal(new Headers(f.calls.at(-1)?.init?.headers).get('If-None-Match'), '"status-v1"');
  assert.equal(f.count(forecastURL), 0);
  assert.ok(f.changes() > 0);
  for (const { init } of f.calls) {
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal(init?.body, undefined);
    for (const header of new Headers(init?.headers).keys()) assert.equal(header, 'if-none-match');
  }
  radar.stop();
  assert.equal(radar.view().source, null);
  assert.ok(radar.view().revision > cached.revision);
  assert.deepEqual(radar.view().history, []);
  assert.equal((await f.run()).stale, true); // A 304 without a cache is not a snapshot.
  assert.equal(new Headers(f.calls.at(-2)?.init?.headers).has('if-none-match'), false);
  radar.stop();
  const rev = radar.view().revision;
  radar.stop();
  assert.equal(radar.view().revision, rev);
});

test('warm installation uses the disk snapshot before any request and retains it across offline stops', async t => {
  const cache = radarCache(join(await tempdir(t), 'public-radar.json'));
  const initial = new ResetRadar({ cache, now: () => start, fetch: async url =>
    Response.json(url === statusURL ? status(start) : page()) });
  assert.equal(initial.initialView(), undefined);
  initial.tick(false, true);
  await initial.settled();
  const good = initial.view();
  assert.equal(good.complete, true);
  initial.stop();
  let now = start + 30_000;
  const calls: string[] = [];
  const warm = new ResetRadar({ cache, now: () => now, fetch: async url => {
    calls.push(String(url));
    return unavailable();
  } });
  const first = warm.initialView()!;
  assert.deepEqual(first.history, good.history);
  assert.deepEqual(first.stats, good.stats);
  assert.deepEqual(first.scheduled, good.scheduled);
  assert.equal(first.updatedAt, start);
  assert.equal(first.expiresAt, start + 3 * minute);
  assert.equal(first.stale, false);
  warm.tick(false, true);
  assert.equal(calls.length, 0);
  now = start + 2 * minute;
  warm.tick(false, true);
  await warm.settled();
  assert.deepEqual(calls, [statusURL]);
  assert.equal(warm.view().stale, false);
  assert.equal(warm.view().error, null);
  assert.equal(warm.view().expiresAt, first.expiresAt);
  now = start + 4 * minute;
  assert.equal(warm.initialView()?.stale, true);
  warm.tick(false, true);
  assert.equal(warm.view().loading, true);
  assert.deepEqual(warm.view().history, good.history);
  await warm.settled();
  assert.ok(calls.includes(statusURL));
  assert.equal(warm.view().stale, true);
  assert.equal(warm.view().updatedAt, start);
  assert.deepEqual(warm.view().history, good.history);
  assert.equal(cache.read(now)?.primary?.checked, start);
  warm.stop();
  assert.equal(cache.read(now)?.primary?.checked, start);
  assert.deepEqual(warm.view().history, []);
  assert.equal(warm.initialView()?.stale, true);
});

test('a new public event is persisted promptly and an aborted revalidation cannot overwrite it', async t => {
  const cache = radarCache(join(await tempdir(t), 'public-radar.json'));
  let now = start;
  const next = entry('1000', 0);
  const slow = Promise.withResolvers<Response>();
  const radar = new ResetRadar({ cache, now: () => now, fetch: async url => {
    if (now === start + 4 * minute) return slow.promise;
    const changed = now > start;
    return Response.json(url === statusURL ?
      status(now, changed ? { latest_reset: next, stats: { total: 3 }, scheduled_reset: null } : {}) :
      page(changed ? [next, recent, previous] : [recent, previous]));
  } });
  radar.tick(false, true);
  await radar.settled();
  now += 2 * minute;
  radar.tick(false, true);
  await radar.settled();
  const updated = cache.read(now);
  assert.equal(updated?.primary?.data.scheduled, null);
  assert.equal(updated?.history?.rows[0]?.id, next.id);
  now += 2 * minute;
  radar.tick(false, true);
  assert.equal(radar.view().loading, true);
  radar.stop();
  slow.resolve(Response.json(status(now)));
  await flush();
  assert.deepEqual(cache.read(now), updated);
  assert.equal(radar.view().history.length, 0);
});

test('no-store on a status or a later history page excludes that entire response from disk', async t => {
  const cache = radarCache(join(await tempdir(t), 'public-radar.json'));
  const headers = { 'Cache-Control': 'no-store' };
  const radar = new ResetRadar({ cache, now: () => start, fetch: async url => {
    if (url === statusURL) return Response.json(status(start), { headers });
    if (url === historyURL) return Response.json(page([recent], 'more'));
    return Response.json(page([previous]), { headers });
  } });
  radar.tick(false, true);
  await radar.settled();
  assert.equal(radar.view().history.length, 2);
  assert.equal(radar.view().complete, true);
  assert.equal(cache.read(start), undefined);
});

test('leaving the tracker keeps the last good history and server retry deadline on return', async () => {
  const f = fixture(url => url === historyURL ? Response.json(page()) :
    new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  const first = await f.run();
  assert.equal(first.history.length, 2);
  assert.equal(first.stale, true);
  assert.ok(first.error);
  assert.equal(first.updatedAt, null);
  f.radar.tick(false, true);
  const reopened = await f.run(minute);
  assert.deepEqual(reopened.history, first.history);
  assert.equal(f.count(statusURL), 1);
  assert.equal(f.count(historyURL), 1);
  await f.run(minute);
  assert.equal(f.count(statusURL), 2);
});

test('all cursors, duplicate IDs, observations, card grants, elapsed time and scheduled deadlines stay distinct', async () => {
  const observed = { ...entry('observed-666', 70), source: { type: 'observed' } };
  const f = fixture((url, now) => Response.json(
    url === statusURL ? status(now, { stats: { total: 4 } }) :
    url === historyURL ? page([plan, recent, previous], 'p_2-3') :
    page([previous, entry('555', 73), observed]),
  ));
  const result = await f.run();
  assert.deepEqual(f.calls.map(c => c.url), [statusURL, historyURL, historyURL + '&cursor=p_2-3']);
  assert.equal(result.complete, true);
  assert.deepEqual(result.history.map(r => r.id), ['888', '777', 'observed-666', '555']);
  assert.equal(result.history[1]?.kind, 'banked');
  assert.equal(result.history[2]?.observed, true);
  assert.equal(result.history[2]?.url, null);
  assert.deepEqual(result.stats, { count: 4, averageMs: 22 * day, longestMs: 56 * day });
  assert.deepEqual(resetStatistics(result.history.slice(-1)), { count: 1, averageMs: null, longestMs: null });
  assert.deepEqual(resetStatistics([]), { count: 0, averageMs: null, longestMs: null });
  const late = await f.run(2 * minute);
  assert.equal(late.scheduled?.deadline, start + minute);
  assert.deepEqual(late.stats, result.stats);
  assert.equal(f.count(historyURL), 1);
});

test('pagination loops and invalid cursors expose only a sample, without replacing a healthy plan', async () => {
  for (const cursor of ['loop', 'https://other.invalid/path', '?id=123', 'a'.repeat(1025)]) {
    const f = fixture((url, now) => Response.json(url === statusURL ? status(now) : page([recent], cursor)));
    const view = await f.run();
    assert.equal(view.stale, false);
    assert.equal(view.complete, false);
    assert.equal(view.source, 'primary');
    assert.equal(view.scheduled?.id, '999');
    assert.equal(view.stats.count, 1);
    assert.match(view.error!, /历史/);
    assert.equal(f.calls.length, cursor === 'loop' ? 3 : 2);
    assert.equal(f.count(forecastURL), 0);
  }
});

test('a changed latest ID and a periodic correction update history, while page/status disagreement stays partial', async () => {
  const corrected = { ...previous, text: 'corrected' };
  const next = entry('1000', 2);
  const f = fixture((url, now) => {
    if (url === statusURL) return Response.json(status(now, now === start ? {} : { latest_reset: next, stats: { total: 3 } }));
    if (now <= start + minute) return Response.json(page());
    return Response.json(page([next, recent, now >= start + 17 * minute ? corrected : previous]));
  });
  assert.equal((await f.run()).complete, true);
  const mismatch = await f.run(minute);
  assert.equal(mismatch.complete, false);
  assert.equal(mismatch.history[0]?.id, '1000');
  assert.equal((await f.run(minute)).complete, true);
  const updated = await f.run(15 * minute);
  assert.equal(updated.history.at(-1)?.text, 'corrected');
  assert.equal(f.count(historyURL), 4);
});

test('valid no-news never triggers failover, watch expires exactly, undated schedule is not an execution', async () => {
  const watch = {
    source: recent.source, expires_at: iso(start + 500), reset_chance_percent: null, text: 'possible',
  };
  const f = fixture((url, now) => Response.json(url === statusURL ? status(now, {
    scheduled_reset: now === start ? null : { ...plan, scheduled_for: null }, active_watch: watch,
  }) : page()));
  const initial = await f.run();
  assert.equal(initial.watch?.chance, null);
  assert.equal(initial.scheduled, null);
  f.advance(500);
  assert.equal(f.radar.view().watch, null);
  assert.ok(f.radar.view().revision > initial.revision);
  const result = await f.run(4 * minute);
  assert.equal(result.scheduled?.deadline, null);
  assert.equal(result.stats.count, 2);
  assert.equal(f.count(forecastURL), 0);
});

test('retries do not renew a cached no-news bulletin and a successful sync clears the warning', async () => {
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === statusURL && (now === start || now >= start + 4 * minute)) {
      return Response.json(status(now, { scheduled_reset: null }));
    }
    return unavailable();
  });
  const first = await f.run();
  assert.equal(first.expiresAt, start + 3 * minute);
  const missed = await f.run(minute);
  assert.equal(missed.stale, false);
  assert.equal(missed.syncFailed, true);
  assert.equal(missed.error, null);
  assert.equal(missed.updatedAt, start);
  assert.equal(missed.scheduled, null);
  const repeated = await f.run(minute);
  assert.equal(repeated.stale, false);
  assert.match(repeated.error!, /连续.*失败/);
  assert.equal(repeated.expiresAt, first.expiresAt);
  f.advance(minute - 1);
  assert.equal(f.radar.view().stale, false);
  f.advance(1);
  assert.equal(f.radar.view().stale, true);
  assert.equal(f.radar.view().error, null);
  assert.equal(f.radar.view().updatedAt, start);
  const recovered = await f.run(minute);
  assert.equal(recovered.updatedAt, start + 4 * minute);
  assert.equal(recovered.stale, false);
  assert.equal(recovered.syncFailed, false);
  assert.equal(recovered.error, null);
});

test('a rate limit cannot extend freshness and a long successful cache lifetime is honored', async () => {
  for (const [seconds, lifetime] of [[60, 3 * minute], [300, 5 * minute]] as const) {
    const f = fixture((url, now) => {
      if (url === historyURL) return Response.json(page());
      if (now === start) return Response.json(status(now), { headers: { 'Cache-Control': 's-maxage=' + seconds } });
      return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
    });
    const first = await f.run();
    assert.equal(first.expiresAt, start + lifetime);
    const limited = await f.run(seconds * 1000);
    assert.equal(limited.expiresAt, first.expiresAt);
    assert.equal(limited.updatedAt, start);
    assert.equal(limited.stale, seconds * 1000 >= lifetime);
    f.advance(lifetime - seconds * 1000);
    f.radar.refresh();
    await f.radar.settled();
    assert.equal(f.radar.view().stale, true);
    assert.equal(f.count(statusURL), 2);
  }
});

test('a missed backup refresh keeps its original validUntil', async () => {
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL && now === start + minute) return Response.json(fallback(now));
    return unavailable();
  });
  await f.run();
  const backup = await f.run(minute);
  assert.equal(backup.expiresAt, start + 6 * minute);
  const missed = await f.run(minute);
  assert.equal(f.count(forecastURL), 2);
  assert.equal(missed.stale, false);
  assert.equal(missed.error, null);
  assert.equal(missed.updatedAt, backup.updatedAt);
  assert.equal(missed.expiresAt, backup.expiresAt);
  f.advance(4 * minute);
  assert.equal(f.radar.view().stale, true);
});

test('two primary failures switch only the bulletin, conflicting times suspend precision and recovery prefers primary', async () => {
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL) return Response.json(fallback(now, iso(start + day)));
    if (now === start || now >= start + 4 * minute) return Response.json(status(now));
    return unavailable();
  });
  const first = await f.run();
  assert.equal(first.source, 'primary');
  const failure = await f.run(minute);
  assert.equal(failure.stale, false);
  assert.equal(failure.error, null);
  assert.equal(failure.expiresAt, first.expiresAt);
  assert.deepEqual(failure.scheduled, first.scheduled);
  assert.equal(failure.updatedAt, start);
  assert.equal(f.count(forecastURL), 0);
  const backup = await f.run(minute);
  assert.equal(backup.source, 'backup');
  assert.equal(backup.stale, false);
  assert.equal(backup.scheduled?.deadline, null);
  assert.equal(backup.scheduled?.conflict, true);
  assert.equal(backup.announcement, undefined);
  assert.deepEqual(backup.history, first.history);
  assert.equal(f.count(archiveURL), 0);
  const primary = await f.run(2 * minute);
  assert.equal(primary.source, 'primary');
  assert.equal(primary.scheduled?.conflict, false);
  assert.equal(primary.scheduled?.deadline, start + minute);
});

test('429 waits for Retry-After even on manual refresh, three unverified minutes enable only the backup', async () => {
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL) return Response.json(fallback(now));
    return now === start ? new Response(null, { status: 429, headers: { 'Retry-After': '300' } }) :
      Response.json(status(now, { scheduled_reset: null }));
  });
  await f.run();
  f.advance(2 * minute);
  f.radar.refresh();
  await f.radar.settled();
  assert.equal(f.count(statusURL), 1);
  assert.equal(f.count(forecastURL), 0);
  const backup = await f.run(minute);
  assert.equal(backup.source, 'backup');
  assert.equal(f.count(statusURL), 1);
  assert.equal((await f.run(2 * minute)).source, 'primary');
  assert.equal(f.count(statusURL), 2);
});

test('backup archive deduplicates source links and excludes intent, expired schedules, policy changes and superseded items', async () => {
  const item = {
    id: '777', sources: [{ url: link('777') }], announcedAt: iso(start - 14 * day), summary: 'completed action',
    eventKind: 'completed', status: 'completed', kind: 'special_global',
  };
  const items = [
    item, { ...item, id: 'duplicate' }, { ...item, eventKind: 'scheduled', id: '1', sources: [] },
    { ...item, status: 'superseded', id: '2', sources: [] }, { ...item, eventKind: 'intent', id: '3', sources: [] },
    { ...item, eventKind: 'policy_change', id: '4', sources: [] },
    { ...item, id: '5', sources: [{ url: link('888') }] },
  ];
  const f = fixture((url, now) => {
    if (url === forecastURL) return Response.json(fallback(now));
    if (url === archiveURL) return Response.json({ items });
    if (url === historyURL) return Response.json(page([recent], 'missing'));
    return unavailable();
  });
  await f.run();
  const view = await f.run(minute);
  assert.equal(view.complete, false);
  assert.equal(view.source, 'backup');
  assert.deepEqual(view.history.map(r => [r.id, r.source]), [['888', 'primary'], ['777', 'backup']]);
  assert.equal(view.stats.averageMs, 7 * day);
});

test('outdated primary and stale, unknown or unavailable backup responses cannot imply new evidence', async () => {
  for (const overrides of [
    { validUntil: iso(start + minute) }, { staleSince: iso(start) },
    { answer: { state: 'unavailable' } }, { answer: { state: 'surprise' } }, { answer: { state: 'checking' } },
  ]) {
    const f = fixture((url, now) => {
      if (url === historyURL) return Response.json(page());
      if (url === forecastURL) return Response.json({ ...fallback(now), ...overrides });
      return Response.json(status(now - 4 * minute));
    });
    await f.run();
    const view = await f.run(minute);
    assert.equal(view.source, null);
    assert.equal(view.stale, true);
    assert.equal(view.stats.count, 2);
    assert.equal(view.scheduled, null);
    assert.equal(view.updatedAt, null);
  }
});

test('a fresh backup confirmation remains an announcement alongside a full, older primary archive', async () => {
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL) {
      const data = fallback(now);
      data.answer.state = 'confirmed';
      return Response.json(data);
    }
    return unavailable();
  });
  const baseline = await f.run();
  const updated = await f.run(minute);
  assert.equal(updated.source, 'backup');
  assert.equal(updated.announcement?.id, '999');
  assert.equal(updated.announcement?.url, link('999'));
  assert.equal(updated.scheduled, null);
  assert.deepEqual(updated.history, baseline.history);
  assert.deepEqual(updated.stats, baseline.stats);
  assert.equal(f.count(archiveURL), 0);
});

test('a pending backup is cancelled on primary recovery and late data cannot overwrite the active snapshot', async () => {
  const slow = Promise.withResolvers<Response>();
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL) return slow.promise;
    return now < start + 3 * minute ? unavailable() : Response.json(status(now, { scheduled_reset: null }));
  });
  await f.run();
  f.advance(minute);
  f.radar.tick();
  await flush();
  const signal = f.calls.find(c => c.url === forecastURL)?.init?.signal;
  assert.ok(signal && !signal.aborted);
  f.advance(2 * minute);
  f.radar.tick();
  await flush();
  const recovered = f.radar.view();
  assert.ok(signal.aborted);
  slow.resolve(Response.json(fallback(start + minute)));
  await flush();
  assert.equal(f.radar.view(), recovered);
  assert.equal(recovered.source, 'primary');
  assert.equal(recovered.scheduled, null);
});

test('stopping a slow request aborts both reads, late replies never refill the cache', async () => {
  const slow = Promise.withResolvers<Response>();
  const f = fixture(() => slow.promise);
  f.radar.tick();
  assert.equal(f.calls.length, 2);
  f.radar.stop();
  const view = f.radar.view();
  assert.ok(f.calls.every(c => c.init?.signal?.aborted));
  slow.resolve(Response.json(status(start)));
  await flush();
  assert.equal(f.radar.view(), view);
  assert.equal(view.history.length, 0);
  assert.equal(view.scheduled, null);
  assert.equal(view.loading, false);
});

test('a five-second request deadline, 60/120/300 second backoff and a fresh retry after a timeout', async t => {
  const triggered = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 5000);
    return triggered.signal;
  });
  const source = new ResetSources(async (_url, options) => {
    triggered.abort(new DOMException('timeout', 'TimeoutError'));
    options?.signal?.throwIfAborted();
    return Response.json(status(start));
  }, () => start);
  await assert.rejects(source.status(new AbortController().signal), { name: 'TimeoutError' });
  t.mock.restoreAll();
  const f = fixture((url, now) => {
    if (url === historyURL) return Response.json(page());
    if (url === forecastURL) return unavailable();
    if (now < start + 8 * minute) throw new DOMException('timeout', 'TimeoutError');
    return Response.json(status(now));
  });
  await f.run();
  for (const [i, seconds] of [60, 120, 300].entries()) {
    await f.run(seconds * 1000 - 1);
    assert.equal(f.count(statusURL), i + 1);
    await f.run(1);
    assert.equal(f.count(statusURL), i + 2);
  }
  assert.equal(f.radar.view().source, 'primary');
  assert.equal(f.radar.view().stale, false);
});

test('backup validity expires between polls and failed revalidation retains the last full primary archive', async () => {
  const f = fixture((url, now) => {
    if (url === forecastURL) return Response.json(fallback(now));
    if (now === start) return Response.json(url === statusURL ? status(now) : page());
    return unavailable();
  });
  const original = await f.run();
  await f.run(15 * minute);
  const backup = await f.run(minute);
  assert.equal(backup.source, 'backup');
  assert.equal(backup.stale, false);
  assert.equal(f.count(archiveURL), 0);
  f.advance(5 * minute);
  const expired = f.radar.view();
  assert.ok(expired.revision > backup.revision);
  assert.equal(expired.stale, true);
  assert.deepEqual(expired.history, original.history);
});

test('unexpected URLs, malformed responses and oversize streams do not become source links or radar data', async () => {
  const f = fixture((url, now) => Response.json(url === statusURL ? status(now, {
    scheduled_reset: { ...plan, source: { type: 'x_post', url: 'https://x.com@untrusted.invalid/thsottiaux/status/999' } },
  }) : page()));
  assert.equal((await f.run()).scheduled?.url, null);
  const signal = new AbortController().signal;
  for (const response of [
    new Response('x'.repeat(1024 * 1024 + 1)), Response.json(status(start), { headers: { 'Content-Length': '9999999' } }),
    Response.redirect('https://untrusted.invalid'), Response.json({ data: { scheduled_reset: false } }),
  ]) {
    const source = new ResetSources(async () => response, () => start);
    await assert.rejects(source.status(signal));
  }
});
