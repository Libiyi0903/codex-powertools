import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import type { LocalResponse, LocalTurn } from '../../src/contracts/local-usage.ts';

const hour = 3_600_000, day = 24 * hour;
const now = new Date(2026, 11, 20, 23, 45).getTime();
const date = (dayOfMonth: number) => new Date(2026, 11, dayOfMonth).getTime();
function row(overrides: Partial<LocalResponse> = {}): LocalResponse {
  return {
    at: now - 1, model: 'gpt-6.3-astra', input: 100, cache: 60, writes: 0, output: 5,
    guardian: false, child: false, compaction: false, ...overrides,
  };
}
function turn(at: number, status: LocalTurn['status']): LocalTurn {
  return { at, status, model: null, durationMs: 7, error: status === 'failed' ? 'other' : null };
}
function summary(responses: LocalResponse[], turns: LocalTurn[] = []) {
  return summarizeLocal({ responses, turns, partial: false }, now).ranges.week!;
}

test('Standard costs split cached input once and select the rate for the full prompt per request', () => {
  const estimate = (values: Partial<LocalResponse>) => summary([row(values)]).cost;
  assert.equal(estimate({}), (40 * 8 + 60 * .4 + 5 * 40) / 1e6);
  assert.equal(estimate({ model: 'gpt-6.2-astra' }), .000544);
  assert.equal(estimate({ model: 'gpt-6-astra' }), .00071);
  assert.equal(estimate({ model: 'gpt-6.2-sol' }), .000136);
  assert.equal(estimate({ model: 'gpt-6.1-terra' }), .000068);
  assert.equal(estimate({ model: 'gpt-6-luna' }), .0000071);
  assert.equal(estimate({ input: 272000, cache: 0, output: 0 }), 2.176);
  assert.equal(estimate({ input: 272001, cache: 272000, output: 1 }), .217676);
  assert.equal(estimate({ model: 'gpt-6-luna', input: 272001, cache: 272000, output: 1 }), .00544095);
  assert.equal(summary([row({ input: 272000, cache: 0, output: 0 }), row({ input: 1, cache: 0, output: 0 })]).cost,
    2.176008);
});

test('Unknown prices, missing cache-write tier, priced zero and empty buckets stay distinct', () => {
  const noPrice = [row({ model: null }), row({ model: 'gpt-6.3-astra-alt' }), row({ model: 'constructor' }),
    row({ writes: null }), row({ writes: 1 })];
  const unpriced = summary(noPrice);
  assert.equal(unpriced.requests, 5);
  assert.equal(unpriced.tokens, 525);
  assert.equal(unpriced.cost, null);
  assert.equal(unpriced.priced, 0);
  assert.ok(unpriced.models.some(m => m.model === '未知模型'));
  assert.ok(unpriced.heat.every(b => b.cost === null));
  assert.ok(unpriced.points.every(b => b.cost === null));
  const mixed = summary([...noPrice, row({ at: date(14), input: 0, cache: 0, output: 0 }), row({ at: date(15) })]);
  assert.equal(mixed.cost, .000544);
  assert.equal(mixed.priced, 2);
  assert.equal(mixed.heat[0]!.cost, 0);
  assert.equal(mixed.heat[0]!.priced, 1);
  assert.equal(mixed.heat.find(b => b.start <= date(15) && date(15) < b.end)!.cost, .000544);
  assert.equal(mixed.heat[1]!.cost, null);
  assert.equal(mixed.heat.at(-1)!.cost, null);
  assert.equal(mixed.heat.at(-1)!.requests, 5);
  assert.equal(summary([]).cost, null);
});

test('Approvals are separate, compression and child responses included, and outcomes counted only from turns', () => {
  const data = summary([
    row({ at: date(14) }), row({ at: date(15), child: true, model: 'gpt-6-luna' }),
    row({ child: true, guardian: true }), row({ child: true, compaction: true }),
  ], [turn(date(14) - 1, 'failed'), turn(date(14), 'failed'), turn(date(15), 'interrupted'),
    turn(date(15), 'completed'), turn(now, 'failed')]);
  assert.deepEqual([data.requests, data.children, data.guardians, data.compactions], [3, 2, 1, 1]);
  assert.deepEqual([data.input, data.cache, data.output, data.tokens, data.priced], [300, 180, 15, 315, 3]);
  assert.deepEqual(data.models.map(m => [m.model, m.requests, m.tokens]),
    [['gpt-6.3-astra', 2, 210], ['gpt-6-luna', 1, 105]]);
  assert.equal(data.cost, .0010951);
  assert.deepEqual([data.completed, data.failed, data.interrupted], [1, 1, 1]);
  assert.deepEqual(data.errors, [turn(date(14), 'failed')]);
  assert.equal(data.models[0]!.buckets[0], 1);
  assert.equal(data.models[0]!.buckets[31], 1);
  assert.equal(data.turnBuckets[0]!.failed, 1);
  assert.equal(data.turnBuckets.length, 32);
});

test('AGY 32 buckets share exact inclusive starts and exclusive ends across cards and timelines', () => {
  const start = date(14), cutoff = now + 17;
  const edges = Array.from({ length: 33 }, (_, i) => start + Math.ceil(i * (cutoff - start) / 32));
  const times = edges.flatMap(at => [at - 1, at]);
  const { week } = summarizeLocal({
    responses: times.map(at => row({ at })), turns: times.map(at => turn(at, 'completed')), partial: false,
  }, cutoff).ranges;
  assert.ok(week);
  assert.equal(week.requests, 64);
  assert.equal(week.points.length, 32);
  assert.equal(week.heat.reduce((total, b) => total + b.requests, 0), week.requests);
  assert.equal(week.heat.reduce((total, b) => total + b.tokens, 0), week.tokens);
  for (const [i, point] of week.points.entries()) {
    assert.equal(point.start, edges[i]);
    assert.equal(point.end, edges[i + 1]);
    assert.equal(point.requests, 2);
    assert.equal(point.tokens, 210);
    assert.equal(point.cost, .001088);
    assert.equal(week.models[0]!.buckets[i], 2);
    assert.equal(week.turnBuckets[i]!.completed, 2);
  }
});

test('Each of the 371 heat cells includes its first millisecond and excludes the next start', () => {
  const start = date(14), cutoff = now + 17;
  const edges = Array.from({ length: 372 }, (_, i) => start + Math.ceil(i * (cutoff - start) / 371));
  const responses = edges.flatMap(at => [row({ at: at - 1 }), row({ at, model: null })]);
  const week = summarizeLocal({ responses, turns: [], partial: false }, cutoff).ranges.week!;
  assert.equal(week.requests, 742);
  assert.equal(week.heat.length, 371);
  for (const [i, b] of week.heat.entries()) {
    assert.deepEqual(b, { start: edges[i], end: edges[i + 1], requests: 2, tokens: 210, priced: 1, cost: .000544 });
  }
});

test('Calendar, rolling 24-hour and week-quota ranges have independent boundaries', () => {
  const cycleStart = date(16) + 4 * hour + 500;
  const responses = [date(-9) - 1, date(-9), date(14) - 1, date(14), cycleStart - 1, cycleStart,
    now - day - 1, now - day, date(20), now - 1, now].map(at => row({ at }));
  const data = { responses, turns: [], partial: false };
  const { ranges } = summarizeLocal(data, now, cycleStart + 7 * day);
  for (const s of Object.values(ranges)) {
    assert.equal(s.heat.length, 371);
    assert.equal(s.heat[0]!.start, s.start);
    assert.equal(s.heat.at(-1)!.end, s.end);
    for (const key of ['requests', 'tokens', 'priced'] as const) {
      assert.equal(s.heat.reduce((total, b) => total + b[key], 0), s[key]);
    }
    assert.ok(Math.abs(s.heat.reduce((total, b) => total + (b.cost ?? 0), 0) - s.cost!) < 1e-12);
  }
  assert.equal(ranges.month!.start, date(-9));
  assert.equal(ranges.month!.requests, 9);
  assert.equal(ranges.week!.requests, 7);
  assert.equal(ranges.today!.requests, 2);
  assert.equal(ranges['24h']!.requests, 3);
  assert.equal(ranges['24h']!.heat[0]!.start, now - day);
  assert.equal(ranges['24h']!.heat.at(-1)!.end, now);
  assert.equal(ranges.cycle!.start, cycleStart);
  assert.equal(ranges.cycle!.requests, 5);
  assert.equal(ranges.cycle!.heat[0]!.requests, 1);
  for (const reset of [undefined, NaN, now, now + 7 * day + 1]) {
    assert.equal(summarizeLocal(data, now, reset).ranges.cycle, undefined);
  }
});

test('Latest follows ordinary activity and turn-only days, including a midnight boundary', () => {
  const data = { responses: [row({ at: date(16) }), row({ guardian: true })], turns: [turn(date(18), 'failed')], partial: false };
  for (const cutoff of [date(19), now]) {
    const { latest } = summarizeLocal(data, cutoff).ranges;
    assert.equal(latest!.start, date(12));
    assert.equal(latest!.end, date(19));
    assert.equal(latest!.failed, 1);
    assert.equal(latest!.requests, 1);
    assert.equal(latest!.heat.length, 371);
  }
});

test('Latest can reach into the six preceding calendar dates without extending the 30-day range', () => {
  const data = { responses: [row({ at: date(-15) }), row({ at: date(-9) })], turns: [], partial: false };
  const { latest, month } = summarizeLocal(data, now).ranges;
  assert.equal(latest!.start, date(-15));
  assert.equal(latest!.end, date(-8));
  assert.equal(latest!.requests, 2);
  assert.equal(month!.requests, 1);
  data.responses.pop();
  assert.equal(summarizeLocal(data, now).ranges.latest!.start, date(14));
});

test('Only top eight model rows and the last 50 failures are sent, without extra source fields', () => {
  const responses = Array.from({ length: 10 }, (_, i) => ({
    ...row({ model: 'model-' + i, input: 1000 + i }), id: 'private-id',
  }));
  const turns = Array.from({ length: 55 }, (_, i) => ({ ...turn(now - 100 + i, 'failed'), raw: 'private-body' }));
  const result = summary(responses, turns);
  assert.equal(result.models.length, 8);
  assert.equal(result.models[0]!.model, 'model-9');
  assert.equal(result.requests, 10);
  assert.equal(result.failed, 55);
  assert.equal(result.errors.length, 50);
  assert.equal(result.errors[0]!.at, now - 46);
  assert.equal(result.errors.at(-1)!.at, now - 95);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('Malformed counts never contaminate totals, upstream partial evidence is preserved', () => {
  const responses = [row(), row({ at: NaN }), row({ cache: 101 }), row({ input: -1 }), row({ output: 1.2 })];
  const view = summarizeLocal({ responses, turns: [], partial: false }, now);
  assert.equal(view.partial, true);
  assert.equal(view.ranges.today!.requests, 1);
  assert.equal(view.ranges.today!.tokens, 105);
  assert.equal(view.ranges.today!.missingUsage, true);
  assert.equal(summarizeLocal({ responses: [], turns: [], partial: true }, now).partial, true);
});

test('only confirmed omissions within the selected half-open interval set the usage warning', () => {
  const data = { responses: [row()], turns: [], partial: false, projectionLag: true,
    missingUsageAt: [date(14), now], pendingUsageAt: [now - 1] };
  const ranges = summarizeLocal(data, now, now + day).ranges;
  for (const s of [ranges.latest!, ranges.week!, ranges.month!]) {
    assert.equal(s.missingUsage, true);
    assert.equal(s.pendingUsage, true);
    assert.equal(s.requests, 1);
  }
  for (const s of [ranges.today!, ranges['24h']!, ranges.cycle!]) {
    assert.ok(!s.missingUsage);
    assert.equal(s.pendingUsage, true);
    assert.equal(s.requests, 1);
  }
  const later = summarizeLocal({ ...data, missingUsageAt: [], pendingUsageAt: [] }, now);
  assert.ok(!later.ranges.week!.missingUsage && !later.ranges.week!.pendingUsage);
  assert.equal(later.ranges.week!.cost, ranges.week!.cost);
});
