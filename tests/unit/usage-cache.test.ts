import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { observeUsageCache } from '../../src/frontend/quota/desktop-usage-cache-observer.ts';
import type { CachedUsage } from '../../src/frontend/quota/desktop-usage-cache-observer.ts';
import { cacheReading, QuotaService } from '../../src/backend/quota/quota-controller.ts';
import type { QuotaRead } from '../../src/backend/quota/quota-controller.ts';

const now = Date.now();
const reset = Math.floor(now / 1000) + 36000;
const period = { limit_window_seconds: 604800, used_percent: 16, reset_at: reset };
function query() {
  return {
    queryKey: ['rate-limit-status', 'member-a', 'team'],
    getObserversCount: () => 1, isActive: () => false,
    state: { status: 'success', dataUpdatedAt: now, isInvalidated: false, data: {
      user_id: 'member-a', account_id: 'team', credits: 'not-for-export', plan_type: 'pro',
      rate_limit: { primary_window: { ...period }, secondary_window: null as typeof period | null },
    } },
  };
}

function fixture(crypto: unknown = webcrypto) {
  const q = query(), queries = [q];
  const listeners = new Set<(event: { type: string; query: typeof q }) => void>();
  let stop!: () => void, expires!: () => void;
  let signals = 0, finds = 0;
  const info = { queryKey: ['vscode', 'account-info'], getObserversCount: () => 0, state: {
    status: 'success', data: { accountId: 'team', authenticatedUserId: 'member-a', hasChatGptToken: true },
  } };
  const cache = {
    find(filter: unknown) {
      assert.equal(JSON.stringify(filter), '{"queryKey":["vscode","account-info"],"exact":true}');
      return info;
    },
    findAll(filter: unknown) {
      assert.equal(JSON.stringify(filter), '{"queryKey":["rate-limit-status"]}');
      finds++;
      return queries;
    },
    subscribe(listener: (event: { type: string; query: typeof q }) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const provider = { memoizedProps: { client: { getQueryCache: () => cache } } };
  const window = {
    __codexRoot: { _internalRoot: { current: { child: provider } } },
    addEventListener(_event: string, f: () => void) { stop = f; },
    removeEventListener() {},
    clearTimeout() {}, setTimeout(fn: () => void) { expires = fn; },
    dispatchEvent(e: Event) {
      assert.equal(e.type, 'codex-powertools-usage-changed');
      assert.equal('detail' in e, false);
      signals++;
    },
  };
  const handle: ReturnType<typeof observeUsageCache> = runInNewContext(
    '(' + observeUsageCache.toString() + ')("salt",8000)', { window, Event, crypto, TextEncoder });
  return { q, queries, info, handle, listeners, signals: () => signals, finds: () => finds,
    hide: () => stop(), expire: () => expires(),
    send(type = 'updated', item = q) { for (const listener of listeners) listener({ type, query: item }); } };
}

test('the subscribed cache exports only scoped digests, numeric windows and the real update time', async () => {
  const f = fixture();
  const first = await f.handle.read();
  assert.equal(f.handle.waiting, undefined);
  const hash = (s: string) => createHash('sha256').update('salt:' + s).digest('hex');
  assert.deepEqual(JSON.parse(JSON.stringify(first)), { binding: hash('team'),
    member: hash(JSON.stringify(['member', 'member-a'])), checkedAt: now,
    primary: { windowDurationMins: 10080, usedPercent: 16, resetsAt: reset } });
  assert.equal(await f.handle.read(), first);
  const unrelated = query();
  unrelated.queryKey = ['other'];
  f.send('updated', unrelated);
  assert.equal(f.signals(), 0);
  assert.equal(f.finds(), 1);
  const limits = f.q.state.data.rate_limit;
  limits.secondary_window = { ...period, limit_window_seconds: 18000, used_percent: 100 };
  limits.primary_window.used_percent = 17.25;
  f.send();
  assert.equal(f.signals(), 1);
  assert.deepEqual(cacheReading((await f.handle.read())!, now)?.windows.map(w => w.remaining), [0, 82.75]);
  f.queries.length = 0;
  f.send('removed');
  assert.equal(await f.handle.read(), null);
  assert.equal(f.handle.waiting, 'empty');
  f.hide();
  assert.equal(f.listeners.size, 0);
  assert.equal(await f.handle.read(), null);
});

test('the mounted member remains verifiable while its balance is invalidated, never after a conflict or removal', async () => {
  const f = fixture();
  const approved = await f.handle.read();
  assert.ok(approved);
  const { binding, member } = approved;
  const scope = () => f.handle.owner;
  f.q.state.isInvalidated = true;
  f.send();
  assert.equal(await f.handle.read(), null);
  assert.deepEqual({ ...scope() }, { binding, member });
  f.q.state.data.user_id = 'another';
  f.send();
  await f.handle.read();
  assert.equal(f.handle.owner, undefined);
  f.q.state.data.user_id = 'member-a';
  f.send();
  await f.handle.read();
  assert.deepEqual({ ...scope() }, { binding, member });
  f.queries.push(query());
  f.send('observerAdded');
  await f.handle.read();
  assert.equal(f.handle.owner, undefined);
  f.queries.length = 0;
  f.send('removed');
  await f.handle.read();
  assert.equal(f.handle.owner, undefined);
  f.handle.dispose();
});

test('a mounted desktop login identifies a profile without a quota query, and conflicting observers never cross', async () => {
  const f = fixture();
  f.info.getObserversCount = () => 1;
  const change = () => f.send('updated', { ...f.q, queryKey: f.info.queryKey });
  const initial = await f.handle.read();
  assert.ok(initial);
  const { binding, member } = initial;
  f.queries.length = 0;
  f.send('observerRemoved');
  assert.equal(await f.handle.read(), null);
  assert.deepEqual({ ...f.handle.owner }, { binding, member });
  f.info.state.data.hasChatGptToken = false;
  change();
  await f.handle.read();
  assert.equal(f.handle.owner, undefined);
  f.info.state.data.hasChatGptToken = true;
  f.info.state.data.authenticatedUserId = 'member-b';
  f.queries.push(f.q);
  change();
  assert.equal(await f.handle.read(), null);
  assert.equal(f.handle.owner, undefined);
  f.handle.dispose();
});

test('unmounted, unexpected, sparse, mismatched or ambiguous cache entries cannot supply quota', async () => {
  for (const change of [
    (q: ReturnType<typeof query>) => { q.queryKey = ['rate-limit-status']; },
    (q: ReturnType<typeof query>) => { q.queryKey[0] = 'rate-limit-status-pending'; },
    (q: ReturnType<typeof query>) => { q.state.data.user_id = 'member-b'; },
    (q: ReturnType<typeof query>) => { q.state.data.account_id = 'other'; },
    (q: ReturnType<typeof query>) => { q.state.isInvalidated = true; },
    (q: ReturnType<typeof query>) => { q.getObserversCount = () => 0; },
    (q: ReturnType<typeof query>) => { q.state.status = 'error'; },
    (q: ReturnType<typeof query>) => { q.state.data.rate_limit.primary_window.used_percent = NaN; },
    (q: ReturnType<typeof query>) => { q.state.data.rate_limit.primary_window.reset_at *= 1000; },
    (q: ReturnType<typeof query>) => { q.state.data.rate_limit.secondary_window = period; },
  ]) {
    const f = fixture();
    change(f.q);
    assert.equal(await f.handle.read(), null);
    f.expire();
    assert.equal(f.listeners.size, 0);
  }
  const f = fixture();
  f.queries.push(query());
  assert.equal(await f.handle.read(), null);
  f.handle.dispose();
});

test('a push with no sidebar observer requires a current login for the exact account and member', async () => {
  const f = fixture();
  f.q.getObserversCount = () => 0;
  assert.equal(await f.handle.read(), null);
  f.info.getObserversCount = () => 1;
  const change = () => f.send('updated', { ...f.q, queryKey: f.info.queryKey });
  change();
  assert.ok(await f.handle.read());
  f.info.state.data.authenticatedUserId = 'member-b';
  change();
  assert.equal(await f.handle.read(), null);
  f.info.state.data.authenticatedUserId = 'member-a';
  f.info.state.data.accountId = 'other';
  change();
  assert.equal(await f.handle.read(), null);
  f.info.state.data.accountId = 'team';
  f.info.state.data.hasChatGptToken = false;
  change();
  assert.equal(await f.handle.read(), null);
  f.handle.dispose();
});

test('a superseded or disposed cache read cannot return late member digests', async () => {
  for (const abort of [false, true]) {
    const job = Promise.withResolvers<ArrayBuffer>();
    const f = fixture({ subtle: { digest: () => job.promise } });
    const pending = f.handle.read();
    if (abort) f.handle.dispose();
    else f.send('removed');
    job.resolve(new ArrayBuffer(32));
    assert.equal(await pending, null);
    f.handle.dispose();
  }
});

const owner = { binding: 'team', member: 'A' };
function update(used: number, at = now): CachedUsage {
  return { ...owner, checkedAt: at, primary: { windowDurationMins: 10080, usedPercent: used, resetsAt: reset } };
}
const balance = (v: ReturnType<QuotaService['current']>) => v.state === 'ready' ? v.windows[0]?.remaining : null;
const result = (remaining: number): QuotaRead => ({ state: 'ready', windows: [{ minutes: 10080, remaining, resetsAt: reset }],
  verified: { member: 'A', subject: 's' } });

test('late account verification cannot overwrite a newer cache notification, even for one frame', async () => {
  const request = Promise.withResolvers<QuotaRead>();
  let clock = now;
  const service = new QuotaService({ stamp: () => 'stable', binding: () => 'team',
    read: () => request.promise }, () => clock);
  service.observe(false, undefined, owner);
  service.sample();
  service.observeCache(update(16, ++clock));
  const checkedAt = clock;
  clock += 1000;
  request.resolve(result(85));
  await flush();
  const view = service.current();
  assert.ok(view.state === 'ready' && view.fromCache && !view.refreshing);
  assert.deepEqual([balance(view), view.checkedAt], [84, checkedAt]);
  service.clear();
});

test('fresh cache updates do not start reads, repeat samples cannot extend the fallback deadline', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({ stamp: () => 'stable', binding: () => 'team',
    async read() { calls++; return result(85); } }, () => clock);
  service.observeCache(update(90));
  assert.equal(balance(service.current()), null);
  service.observe(false, undefined, owner);
  service.sample(); await flush();
  const first = update(16, ++clock);
  service.observeCache(first);
  assert.equal(balance(service.sample()), 84);
  assert.equal(service.personal().availableCount, null);
  clock += 10;
  for (const rejected of [{ ...update(98, clock), member: 'B' }, { ...update(98, clock), binding: 'other' },
    update(98, now), update(98, clock + 1), update(13, clock)]) {
    service.observeCache(rejected);
    assert.equal(balance(service.current()), 84);
  }
  service.observeCache(update(17, clock));
  assert.equal(balance(service.sample()), 83);
  const last = clock;
  clock += 119999;
  service.observeCache(update(17, last));
  service.sample(false, true);
  assert.equal(calls, 1);
  clock++;
  service.sample();
  assert.equal(calls, 2);
  service.observe(true, undefined, owner);
  service.observeCache(update(90, last));
  assert.equal(balance(service.current()), null);
  service.clear();
});
