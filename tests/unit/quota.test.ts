import assert from 'node:assert/strict';
import { writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { QuotaService, readWindows } from '../../src/backend/quota/quota-controller.ts';
import type { QuotaView, QuotaResult } from '../../src/contracts/quota.ts';
import { describeQuota } from '../../src/frontend/quota/quota-display.ts';
import { createQuotaSource } from '../../src/adapters/app-server/account-source.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const now = Date.UTC(2026, 11, 19, 12, 0, 0);
const short = { windowDurationMins: 300, usedPercent: 26.5, resetsAt: now / 1000 + 3599 };
const week = { windowDurationMins: 10080, usedPercent: 62, resetsAt: now / 1000 + 302400 };
const keyed = (primary: unknown, secondary?: unknown) => ({
  rateLimits: { primary: short }, rateLimitsByLimitId: {
    codex: { primary, secondary, limitId: 'codex' }, other: { primary: short },
  },
});
function ready(remaining: number): QuotaResult {
  return { state: 'ready', windows: [{ minutes: 10080, remaining, resetsAt: null }] };
}
const model = (primary: unknown, secondary?: unknown, when = now) => {
  const source = readWindows(keyed(primary, secondary), now);
  return describeQuota({ ...source, checkedAt: now } as QuotaView, when);
};

test('keyed limits win, short is outside weekly, legacy single window and actual zero are preserved', () => {
  assert.deepEqual(readWindows(keyed(week, short), now), { state: 'ready', windows: [
    { minutes: 300, remaining: 73.5, resetsAt: short.resetsAt },
    { minutes: 10080, remaining: 38, resetsAt: week.resetsAt },
  ] });
  assert.deepEqual(readWindows({ rateLimits: { primary: { ...week, usedPercent: 100, resetsAt: null } } }, now), ready(0));
  assert.equal(model(week).items[0]?.short, '周');
  assert.equal(model(short).items[0]?.short, '5h');
  assert.equal(model({ ...short, windowDurationMins: 15 }).items[0]?.title, '15 分钟额度');
  assert.equal(model({ ...short, windowDurationMins: 1440 }).items[0]?.title, '1 天额度');
  assert.equal(model({ ...short, usedPercent: 100 }).items[0]?.percent, '0%');
  assert.equal(model({ ...short, usedPercent: 99.99 }).items[0]?.percent, '<0.1%');
  assert.equal(model({ ...short, usedPercent: 0 }).items[0]?.percent, '100%');
});

test('quota tone follows the unrounded balance for short and weekly windows', () => {
  for (const source of [short, week]) {
    assert.deepEqual([0, 50, 50.01, 81, 99.99, 100].map(usedPercent =>
      model({ ...source, usedPercent }).items[0]?.tone),
      ['healthy', 'healthy', 'warning', 'warning', 'warning', 'critical']);
  }
  assert.equal(describeQuota({ state: 'network' }, now).items.length, 0);
});

test('no quota is borrowed from other meters, history, malformed or conflicting records', () => {
  for (const bad of [null, {}, keyed(null), { rate_limits: { primary: week } },
    { rateLimitsByLimitId: { other: { primary: week } }, rateLimits: { primary: short } },
    { rateLimits: { limitId: 'other', primary: week } },
    keyed(week, { ...week, usedPercent: 0 }), keyed({ ...short, windowDurationMins: 0 })]) {
    assert.deepEqual(readWindows(bad, now), { state: 'no-limits' });
  }
  for (const value of [null, -10, 101, '15', Infinity, NaN, undefined]) {
    assert.deepEqual(readWindows(keyed({ ...week, usedPercent: value }), now), { state: 'no-limits' });
  }
  assert.equal(model(week, week).items.length, 1);
  assert.deepEqual(model(week, { ...short, usedPercent: '1' }).items.map(w => w.minutes), [10080]);
});

test('Unix seconds drive local reset clocks and exact seven-day pacing, no invented full quota', () => {
  const display = model(week, short);
  assert.deepEqual(display.items.map(w => w.title), ['5 小时额度', '每周额度']);
  assert.equal(display.items[0]?.countdown, '00:59:59');
  assert.equal(display.items[1]?.countdown, '3 天 12:00:00');
  assert.equal(display.pace?.timeLeft, 50);
  assert.equal(display.pace?.delta, -12);
  assert.equal(model({ ...week, usedPercent: 42 }).pace?.delta, 8);
  assert.equal(model({ ...week, usedPercent: 50 }).pace?.delta, 0);
  assert.equal(model(week, short, now + 3599000).items.length, 1);
  assert.equal(model(week, short, now + 302400000).state, 'expired');
  assert.equal(model(short).pace, null);
  assert.equal(model({ ...week, resetsAt: now / 1000 + 604801 }).pace, null);
  for (const resetsAt of [null, 'tomorrow', 0, Date.now(), NaN]) {
    const v = model({ ...week, resetsAt });
    assert.equal(v.pace, null);
    assert.equal(v.items[0]?.countdown, null);
  }
  const date = new Date(short.resetsAt * 1000);
  assert.ok(display.items[0]?.reset.endsWith(String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')));
  assert.deepEqual(readWindows(keyed({ ...short, resetsAt: now / 1000 }), now), { state: 'expired' });
});

const hour = 3_600_000;
function weeklyPace(usedPercent: number, elapsed: number) {
  const window = { ...week, usedPercent, resetsAt: (now + 7 * 24 * hour) / 1000 };
  return model(window, undefined, now + elapsed).pace;
}

test('weekly pace separates actual remaining quota, daily budget and projected duration', () => {
  const pace = weeklyPace(26, 18 * hour);
  assert.ok(pace);
  assert.equal(pace.quotaLabel, '74%');
  assert.equal(pace.timeLabel, '89.3%');
  assert.equal(pace.dayIndex, 1);
  assert.equal(pace.status, 'fast');
  assert.equal(pace.delta, -15.3);
  assert.equal(pace.dailyBudget, 74 / 6.25);
  assert.equal(pace.dailyUsed?.toFixed(2), '34.67');
  assert.equal(pace.durationLabel, '2.1 天');
  assert.equal(pace.projectedDaysLeft?.toFixed(1), '2.1');
  assert.equal(pace.willLastUntilReset, false);
  assert.equal(weeklyPace(26, 24 * hour)?.dayIndex, 2);
});

test('weekly estimates distinguish hours, minutes and a depleted secondary window', () => {
  assert.equal(weeklyPace(75, 12 * hour)?.durationLabel, '4 小时');
  assert.equal(weeklyPace(96, 12 * hour)?.durationLabel, '30 分钟');
  assert.equal(weeklyPace(99.99, 12 * hour)?.durationLabel, '不足 1 分钟');
  const empty = { ...short, usedPercent: 100 };
  assert.equal(model(week, empty).pace?.otherDepleted, true);
  assert.equal(model(week, empty, now + 3599000).pace?.otherDepleted, false);
  assert.equal(model(week).pace?.otherDepleted, false);
});

test('balances and native rounded readings do not cross display or projection thresholds', () => {
  assert.equal(model({ ...week, usedPercent: 80.01 }).items[0]?.percent, '<20%');
  assert.equal(model({ ...week, usedPercent: 50.01 }).items[0]?.percent, '<50%');
  assert.equal(model({ ...week, usedPercent: 1.99 }).items[0]?.percent, '>98%');
  assert.equal(model({ ...week, usedPercent: 99.9 }).items[0]?.percent, '0.1%');
  assert.equal(weeklyPace(1.9999999, 18 * hour)?.dailyUsed, null);
  assert.notEqual(weeklyPace(99.9999999, 18 * hour)?.status, 'depleted');
  assert.notEqual(weeklyPace(.0000004, 18 * hour)?.status, 'untouched');
  const pace = (remaining: number) => describeQuota({ state: 'ready', checkedAt: now, mirrored: true,
    windows: [{ minutes: 10080, remaining, rounded: true, resetsAt: week.resetsAt }] }, now).pace;
  assert.equal(pace(98)?.uncertain, true);
  assert.equal(pace(98)?.projectedDaysLeft, null);
  assert.equal(pace(97)?.willLastUntilReset, true);
});

test('a projection needs six elapsed hours and at least 2% used, independent of display rounding', () => {
  assert.equal(weeklyPace(0, 0)?.status, 'untouched');
  assert.equal(weeklyPace(0, 36 * hour)?.projectedDaysLeft, null);
  const early = weeklyPace(30, 6 * hour - 1);
  assert.equal(early?.status, 'early');
  assert.equal(early?.projectedDaysLeft, null);
  assert.equal(weeklyPace(30, 6 * hour)?.status, 'fast');
  assert.equal(weeklyPace(1.999, 6 * hour)?.projectedDaysLeft, null);
  assert.equal(weeklyPace(2, 6 * hour)?.projectedDaysLeft, 12.25);
  assert.equal(weeklyPace(2, 6 * hour)?.willLastUntilReset, true);
});

test('pace thresholds use percentage points before rounding and include an exact reset match', () => {
  const midweek = 84 * hour;
  assert.equal(weeklyPace(60, midweek)?.status, 'fast');
  assert.equal(weeklyPace(59.99, midweek)?.status, 'steady');
  assert.equal(weeklyPace(45, midweek)?.status, 'surplus');
  assert.equal(weeklyPace(45.01, midweek)?.status, 'steady');
  assert.equal(weeklyPace(50, midweek)?.willLastUntilReset, true);
  assert.equal(weeklyPace(50.01, midweek)?.willLastUntilReset, false);
});

test('the final day uses the remaining balance, and exhausted or expired quota cannot last until reset', () => {
  assert.equal(weeklyPace(90, 144 * hour)?.isFinalDay, false);
  const final = weeklyPace(90, 156 * hour);
  assert.equal(final?.isFinalDay, true);
  assert.equal(final?.dayIndex, 7);
  assert.equal(final?.dailyBudget, 10);
  assert.equal(final?.willLastUntilReset, true);
  const zero = weeklyPace(100, 168 * hour - 1);
  assert.equal(zero?.status, 'depleted');
  assert.equal(zero?.dailyBudget, 0);
  assert.equal(zero?.projectedDaysLeft, 0);
  assert.equal(zero?.willLastUntilReset, false);
  assert.equal(weeklyPace(100, 168 * hour), null);
});

test('manual refresh keeps recent windows visible, coalesces and clears on an empty reply', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<QuotaResult>>[] = [];
  let clock = now;
  const service = new QuotaService({
    stamp: () => 'one',
    read() {
      const job = Promise.withResolvers<QuotaResult>();
      jobs.push(job);
      return job.promise;
    },
  }, () => clock);
  const loading = { state: 'loading' };
  assert.deepEqual(service.sample(), loading);
  assert.deepEqual(service.sample(true), loading);
  assert.equal(jobs.length, 1);
  jobs[0]!.resolve(ready(97));
  await flush();
  const first = service.sample();
  assert.deepEqual(first, { ...ready(97), checkedAt: now });
  assert.equal(service.sample(), first);
  assert.deepEqual(service.sample(true), { ...first, refreshing: true });
  assert.deepEqual(service.sample(true), { ...first, refreshing: true });
  assert.equal(jobs.length, 2);
  jobs[1]!.resolve({ state: 'no-limits' });
  await flush();
  assert.deepEqual(service.sample(), { state: 'no-limits' });
  assert.deepEqual(service.sample(true), { state: 'no-limits' });
  clock += 3000;
  assert.deepEqual(service.sample(true), loading);
  jobs[2]!.resolve(ready(71));
  await flush();
  assert.deepEqual(service.sample(), { ...ready(71), checkedAt: clock });
  clock += 120_000;
  assert.deepEqual(service.sample(), { ...ready(71), checkedAt: clock - 120_000, refreshing: true });
  assert.equal(jobs.length, 4);
  service.clear();
});

test('manual refresh keeps only live windows when one or both reset during the request', async () => {
  let clock = now, calls = 0;
  const pending = Promise.withResolvers<QuotaResult>();
  const service = new QuotaService({
    stamp: () => 'same', binding: () => 'A',
    async read() {
      if (++calls > 1) return pending.promise;
      return readWindows(keyed({ ...short, resetsAt: now / 1000 + 2 }, { ...week, resetsAt: now / 1000 + 5 }), clock);
    },
  }, () => clock);
  service.sample(); await flush();
  clock += 1_000;
  assert.equal(service.sample(true).state, 'ready');
  clock += 1_000;
  assert.deepEqual(service.sample(), { state: 'ready', refreshing: true, checkedAt: now,
    windows: [{ minutes: 10080, remaining: 38, resetsAt: now / 1000 + 5 }] });
  clock += 3_000;
  assert.deepEqual(service.sample(), { state: 'loading' });
  assert.equal(calls, 2);
  pending.resolve(ready(84)); await flush();
  assert.deepEqual(service.sample(), { ...ready(84), checkedAt: clock });
  service.clear();
});

test('a second login signal cannot erase the new desktop account while a manual refresh is pending', async () => {
  let stamp = 'A', binding = 'A', calls = 0;
  const previous = Promise.withResolvers<QuotaResult>();
  const service = new QuotaService({
    stamp: () => stamp, binding: () => binding,
    async read() {
      if (++calls === 2) return previous.promise;
      return ready(binding === 'A' ? 92 : 21);
    },
  }, () => now);
  service.sample(); await flush();
  assert.deepEqual(service.sample(true), { ...ready(92), checkedAt: now, refreshing: true });
  service.observe(true, undefined, { binding: 'B' });
  stamp = 'B';
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { state: 'identity' });
  binding = 'B';
  assert.deepEqual(service.sample(true), { state: 'loading' });
  await flush();
  previous.resolve(ready(91)); await flush();
  assert.deepEqual(service.sample(), { ...ready(21), checkedAt: now });
  service.clear();
});

test('same-plan account switch, logout and late responses clear every subscriber and old failures', async () => {
  const old = Promise.withResolvers<QuotaResult>();
  let stamp = 'a', calls = 0, disconnected = 0;
  const signals: AbortSignal[] = [];
  let changed!: () => void;
  const service = new QuotaService({
    stamp: () => stamp, watch: fn => { changed = fn; return () => { disconnected++; }; },
    async read(signal) {
      signals.push(signal);
      calls++;
      if (calls === 1) return ready(92);
      if (calls === 2) return old.promise;
      if (calls === 3) return ready(36);
      if (calls === 4) return { state: 'signed-out' };
      return ready(64);
    },
  }, () => now);
  service.sample();
  await flush();
  assert.deepEqual(service.sample(), { ...ready(92), checkedAt: now });
  service.sample(true);
  stamp = 'b';
  changed();
  assert.equal(signals[1]?.aborted, true);
  assert.deepEqual(service.sample(), { state: 'loading' });
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { ...ready(36), checkedAt: now });
  old.resolve(ready(91));
  await flush();
  assert.deepEqual(service.sample(), { ...ready(36), checkedAt: now });
  stamp = 'logout';
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { state: 'signed-out' });
  stamp = 'c';
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { ...ready(64), checkedAt: now });
  assert.equal(calls, 5);
  service.clear();
  assert.equal(disconnected, 1);
});

test('a missed file notification during fetch still invalidates a late response and resets retries', async () => {
  let stamp = 'A', attempt = 0;
  const service = new QuotaService({
    stamp: () => stamp,
    async read() {
      if (++attempt === 1) { stamp = 'B'; return ready(66); }
      if (attempt === 2) throw new Error('private detail');
      return ready(17);
    },
  }, () => now);
  service.sample();
  await flush();
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { state: 'failed' });
  stamp = 'A';
  assert.deepEqual(service.sample(), { state: 'loading' });
  await flush();
  assert.deepEqual(service.sample(), { ...ready(17), checkedAt: now });
  service.clear();
});

test('Plus refresh drops only the expired 5h reading and clears the week immediately on account change', async () => {
  let clock = now, stamp = 'A', calls = 0;
  const pending = Promise.withResolvers<QuotaResult>();
  const service = new QuotaService({
    stamp: () => stamp,
    async read() {
      if (++calls !== 1) return pending.promise;
      return readWindows(keyed(week, { ...short, resetsAt: now / 1000 + 10 }), clock);
    },
  }, () => clock);
  service.sample();
  await flush();
  clock += 10_000;
  const view = service.sample();
  assert.deepEqual(view, { state: 'ready', checkedAt: now, refreshing: true,
    windows: [{ minutes: 10080, remaining: 38, resetsAt: week.resetsAt }] });
  assert.equal(describeQuota(view, clock).items[0]?.short, '周');
  stamp = 'B';
  assert.deepEqual(service.sample(), { state: 'loading' });
  service.clear();
  pending.resolve(ready(44));
  await flush();
});

test('a reset deadline forces a live read before the two-minute interval, then backs off on a failure', async () => {
  let clock = now, requests = 0;
  const service = new QuotaService({
    stamp: () => 'a',
    async read() {
      requests++;
      return requests === 1 ? readWindows(keyed({ ...short, resetsAt: now / 1000 + 10 }), clock) : { state: 'network' };
    },
  }, () => clock);
  service.sample();
  await flush();
  assert.equal(service.sample().state, 'ready');
  clock += 10_000;
  assert.equal(service.sample().state, 'loading');
  await flush();
  assert.equal(service.sample().state, 'network');
  clock += 14_999;
  assert.equal(service.sample().state, 'network');
  clock++;
  assert.equal(service.sample().state, 'loading');
  assert.equal(requests, 3);
  service.clear();
  await flush();
});

test('finishing a turn rechecks limits sooner without querying again on every poll or on backoff', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({
    stamp: () => 'one',
    async read() {
      if (++calls === 1) return ready(93);
      return { state: 'network' };
    },
  }, () => clock);
  service.sample();
  await flush();
  clock += 15_000;
  assert.equal(service.sample(false, true).state, 'ready');
  clock += 14_999;
  assert.equal(service.sample(false, true).state, 'ready');
  clock++;
  assert.deepEqual(service.sample(), { ...ready(93), checkedAt: now, refreshing: true });
  await flush();
  assert.equal(service.sample(false, true).state, 'network');
  assert.equal(calls, 2);
  service.clear();
});

test('unreadable identity invalidates retained data and a late success after shutdown cannot repopulate it', async () => {
  let visible = true, calls = 0;
  const tokens: AbortSignal[] = [];
  const late = Promise.withResolvers<QuotaResult>();
  const service = new QuotaService({
    stamp() { if (!visible) throw new Error('metadata inaccessible'); return 'current'; },
    async read(signal) {
      calls++;
      tokens.push(signal);
      if (calls === 1) return ready(45);
      if (calls === 2) return late.promise;
      return ready(20);
    },
  }, () => now);
  service.sample();
  await flush();
  assert.deepEqual(service.sample(), { ...ready(45), checkedAt: now });
  visible = false;
  assert.deepEqual(service.sample(), { state: 'identity' });
  visible = true;
  assert.equal(service.sample().state, 'loading');
  service.clear();
  assert.equal(tokens[1]?.aborted, true);
  late.resolve(ready(99));
  await flush();
  assert.equal(service.sample().state, 'loading');
  await flush();
  assert.deepEqual(service.sample(), { ...ready(20), checkedAt: now });
  service.clear();
});

test('a fresh desktop account and weekly reply recover the footer after independent identity failure', async () => {
  const service = new QuotaService({
    stamp: () => 'same',
    async read() { return { state: 'identity' }; },
  }, () => now);
  service.sample(); await flush();
  const owner = { binding: 'workspace', member: 'member' };
  service.observe(false, { ...owner, pairedAt: now, primary: { ...week, usedPercent: 16 } }, owner);
  const display = describeQuota(service.sample(), now);
  assert.equal(display.items[0]?.remaining, 84, display.message);
  assert.equal(service.tracker().personal.availableCount, null);
  service.observe(false, { ...owner, pairedAt: now, primary: { ...week, usedPercent: 17 } });
  assert.equal(describeQuota(service.sample(), now).items[0]?.remaining, 83);
  service.observe(false, { ...owner, pairedAt: now, primary: { ...week, usedPercent: 10 } });
  assert.equal(describeQuota(service.sample(), now).items[0]?.remaining, 83);
  assert.equal(service.canMirror(), false);
  service.clear();
});

test('complete desktop replies suppress independent reads until the feed goes silent', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({
    stamp: () => 'same',
    binding: () => 'verified',
    async read() { calls++; return ready(80); },
  }, () => clock);
  const snapshot = { binding: 'verified', primary: short, secondary: week };
  service.observe(false, snapshot);
  assert.equal(service.sample().state, 'loading');
  await flush();
  clock += 10_000;
  service.observe(false, snapshot);
  assert.deepEqual(service.sample(), { ...readWindows(keyed(week, short), clock), checkedAt: clock });
  assert.equal(calls, 1);
  service.observe(false, { ...snapshot, primary: { ...short, usedPercent: 1 } });
  assert.deepEqual(service.sample(), { ...readWindows(keyed(week, short), clock), checkedAt: clock });
  clock += 110_000;
  service.sample();
  assert.equal(calls, 1);
  for (let i = 0; i < 20; i++) {
    service.observe(false, snapshot);
    clock += 45_000;
    service.sample(false, true);
    assert.equal(calls, 1);
  }
  clock += 74_999;
  service.sample();
  assert.equal(calls, 1);
  clock++;
  service.sample();
  assert.equal(calls, 2);
  service.clear();
});

test('a verified startup reply also suppresses early turn reads without a visible ring', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({
    stamp: () => 'same', binding: () => 'A',
    async read(_signal, desktop) {
      calls++;
      const reply = desktop?.();
      return reply ? readWindows({ rateLimits: reply }, clock) : ready(34);
    },
  }, () => clock);
  service.observe(false, { binding: 'A', primary: week, pairedAt: now }, { binding: 'A' });
  service.sample();
  await flush();
  clock += 31_000;
  assert.deepEqual(service.sample(false, true), { ...readWindows(keyed(week), now), checkedAt: now });
  assert.equal(calls, 1);
  clock += 89_000;
  service.sample();
  assert.equal(calls, 2);
  service.clear();
});

test('a calibrated native ring avoids timed reads and keeps its numbers during a later manual refresh', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({
    stamp: () => 'one', binding: () => 'verified',
    async read() { calls++; return readWindows(keyed(week), clock); },
  }, () => clock);
  service.sample();
  await flush();
  const initial = { ...readWindows(keyed(week), now), checkedAt: now };
  for (let i = 0; i < 40; i++) {
    clock += 30_000;
    assert.deepEqual(service.sample(false, true, true), initial);
    assert.equal(calls, 1);
  }
  assert.deepEqual(service.sample(true, false, true), { ...initial, refreshing: true });
  clock += 6_000;
  assert.deepEqual(service.sample(false, false, true), { ...initial, refreshing: true });
  assert.equal(calls, 2);
  await flush();
  assert.deepEqual(service.sample(false, false, true), { ...initial, checkedAt: clock });
  service.clear();
});

test('a stale ring cannot indefinitely mask a conflicting desktop reply, and matching replies restore following', async () => {
  let clock = now, calls = 0;
  const service = new QuotaService({
    stamp: () => 'one', binding: () => 'A',
    async read() { calls++; return readWindows(keyed(week), clock); },
  }, () => clock);
  service.sample();
  await flush();
  const conflict = { binding: 'A', primary: { ...week, resetsAt: week.resetsAt + 60 } };
  clock += 10_000;
  service.observe(false, conflict);
  assert.equal(service.canMirror(), false);
  assert.deepEqual(service.sample(false, false, true), { ...readWindows(keyed(week), now), checkedAt: now });
  service.observe(false, { binding: 'A', primary: week });
  assert.equal(service.canMirror(), true);
  clock += 600_000;
  service.sample(false, false, true);
  assert.equal(calls, 1);
  service.observe(false, conflict);
  service.sample(false, false, true);
  assert.equal(calls, 2);
  await flush();
  assert.equal(service.canMirror(), true);
  service.clear();
});

test('native display cannot bypass manual refresh, an expired window or a login change', async () => {
  let clock = now, stamp = 'one', calls = 0;
  const shortLived = { ...short, resetsAt: now / 1000 + 90 };
  const service = new QuotaService({
    stamp: () => stamp, binding: () => stamp,
    async read() { calls++; return readWindows(keyed(week, shortLived), clock); },
  }, () => clock);
  service.sample();
  await flush();
  clock += 90_000;
  const valid = readWindows(keyed(week), clock);
  assert.deepEqual(service.sample(false, false, true), { ...valid, checkedAt: now, refreshing: true });
  assert.equal(calls, 2);
  await flush();
  clock += 210_000;
  assert.deepEqual(service.sample(true, false, true), { ...valid, checkedAt: now + 90_000, refreshing: true });
  assert.equal(calls, 3);
  stamp = 'two';
  assert.deepEqual(service.sample(false, false, true), { state: 'loading' });
  assert.equal(calls, 4);
  service.clear();
});

test('a fresh native pair can render during cold startup only, never across a login boundary', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<QuotaResult>>[] = [];
  const snapshots: Array<(() => unknown) | undefined> = [];
  const service = new QuotaService({
    stamp: () => 'same', binding: () => 'A',
    read(_signal, desktop) {
      const job = Promise.withResolvers<QuotaResult>();
      jobs.push(job); snapshots.push(desktop);
      return job.promise;
    },
  }, () => now);
  const snapshot = { binding: 'A', primary: short, secondary: week, pairedAt: now };
  assert.equal(service.sample().state, 'loading');
  service.observe(false, { ...snapshot, pairedAt: now - 20_000 }, { binding: 'A' });
  assert.equal(service.sample().state, 'loading');
  service.observe(false, snapshot);
  assert.deepEqual(service.sample(), { ...readWindows(keyed(week, short), now), checkedAt: now, refreshing: true });
  assert.equal(snapshots[0]?.(), snapshot);
  service.observe(true);
  assert.equal(service.sample().state, 'loading');
  service.observe(false, snapshot, { binding: 'A' });
  assert.equal(service.sample().state, 'loading');
  assert.equal(snapshots[0]?.(), undefined);
  jobs[0]!.resolve(ready(96));
  await flush();
  assert.equal(service.sample().state, 'loading');
  jobs[1]!.resolve(ready(24));
  await flush();
  assert.deepEqual(service.sample(), { ...ready(24), checkedAt: now });
  service.clear();
});

test('a shared workspace never reuses a previous member’s balance, forecast or reset information', async () => {
  const binding = 'team';
  let member: string | undefined = 'first';
  let clock = now, reads = 0;
  const service = new QuotaService({
    stamp: () => 'same', binding: () => binding,
    async read() {
      reads++;
      return { ...readWindows(keyed(week), now), verified: { member, subject: 'subject-' + member } };
    },
  }, () => clock);
  service.sample(); await flush();
  assert.ok(describeQuota(service.current(), now).pace);
  // A new window can be the first to report a different member, without
  // having seen a local logout event or a credential file replacement.
  service.observe(false, undefined, { binding, member: 'second' });
  assert.equal(service.sample().state, 'loading');
  await flush();
  assert.deepEqual(service.current(), { state: 'identity' });
  assert.equal(describeQuota(service.current(), now).pace, null);
  assert.equal(service.tracker().personal.availableCount, null);
  assert.equal(reads, 2);
  member = undefined;
  service.sample(true); await flush();
  assert.equal(service.current().state, 'identity');
  member = 'second';
  clock += 3000;
  service.sample(true); await flush();
  assert.equal(service.current().state, 'ready');
  assert.ok(describeQuota(service.current(), now).pace);
  assert.equal(reads, 4);
  service.clear();
});

test('a workspace conflict revokes the old connection and blocks mismatched fallback results', async () => {
  let binding = 'A';
  const service = new QuotaService({
    stamp: () => 'same', binding: () => binding,
    async read() { return ready(84); },
  }, () => now);
  service.sample(); await flush();
  service.observe(false, undefined, { binding: 'B' });
  assert.equal(service.sample().state, 'loading');
  await flush();
  assert.deepEqual(service.sample(), { state: 'identity' });
  binding = 'B';
  service.sample(true); await flush();
  assert.equal(service.sample().state, 'ready');
  service.clear();
});

test('desktop login signals override unchanged stamps and discard in-flight results across A/B/A', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<QuotaResult>>[] = [];
  const signals: AbortSignal[] = [];
  let resets = 0;
  const service = new QuotaService({
    stamp: () => 'same', binding: () => 'A', reset: () => { resets++; },
    read(signal) {
      const job = Promise.withResolvers<QuotaResult>();
      jobs.push(job); signals.push(signal);
      return job.promise;
    },
  }, () => now);
  service.sample(); jobs[0]!.resolve(ready(84)); await flush();
  const before = resets;
  service.observe(false, { binding: 'B', primary: week });
  assert.equal(resets, before + 1);
  assert.deepEqual(service.sample(), { state: 'loading' });
  service.observe(true, { binding: 'A', primary: week });
  assert.equal(signals[1]?.aborted, true);
  assert.deepEqual(service.sample(), { state: 'loading' });
  jobs[2]!.resolve(ready(21)); jobs[1]!.resolve(ready(99)); await flush();
  assert.deepEqual(service.sample(), { ...ready(21), checkedAt: now });
  service.observe(false, { binding: 'A', primary: null, secondary: null });
  assert.deepEqual(service.sample(), { state: 'loading' });
  service.clear();
});

test('切换模型或推理强度保留客户端额度，登录文件变化仍立即失效', async t => {
  const home = await tempdir(t);
  const config = join(home, 'config.toml');
  await writeFile(config, 'model = "a"');
  await writeFile(join(home, 'auth.json'), 'fake');
  const owner = { binding: 'team', member: 'A' };
  let calls = 0, clock = now;
  const service = new QuotaService({
    ...createQuotaSource(home, true), binding: () => owner.binding,
    async read() {
      calls++;
      return { ...readWindows(keyed(week), clock), verified: { member: owner.member, subject: 'one' } };
    },
  }, () => clock);
  t.after(() => service.clear());
  service.observe(false, undefined, owner);
  service.sample();
  await flush();
  const cache = { ...owner, checkedAt: ++clock, primary: { ...week, usedPercent: 63 } };
  service.observeCache(cache);
  const initial = service.sample();
  assert.ok(initial.state === 'ready' && initial.fromCache);

  for (const settings of ['model = "other"', 'model = "other"\nmodel_reasoning_effort = "high"']) {
    await writeFile(join(home, 'config.next'), settings);
    await rename(join(home, 'config.next'), config);
    service.observeCache(cache);
    assert.deepEqual(service.sample(), initial);
    assert.equal(service.generation, 0);
    assert.equal(calls, 1);
  }

  await writeFile(join(home, 'accounts.json'), 'fake-change');
  service.observeCache(cache);
  assert.deepEqual(service.sample(), { state: 'loading' });
  assert.equal(calls, 2);
});

test('file stamp changes on replacement, ignores session appends and never includes file contents', async t => {
  const home = await tempdir(t);
  const source = createQuotaSource(home, true);
  const before = source.stamp();
  await writeFile(join(home, 'auth.json'), 'fake-identity-a');
  const first = source.stamp();
  assert.notEqual(first, before);
  assert.doesNotMatch(first, /fake|identity/);
  await writeFile(join(home, 'session.log'), 'other file');
  assert.equal(source.stamp(), first);
  await writeFile(join(home, 'replacement'), 'fake-identity-b');
  await rename(join(home, 'replacement'), join(home, 'auth.json'));
  assert.notEqual(source.stamp(), first);
  assert.deepEqual(await source.read(new AbortController().signal), { state: 'unavailable' });
});
