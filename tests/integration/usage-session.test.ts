import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { UsageSession } from '../../src/backend/overview/account-usage-session.ts';
import { readUsage } from '../../src/backend/overview/account-usage-model.ts';

const owner = { binding: 'team', member: 'member' };
const dailyUsage = (tokens: number) => readUsage({
  summary: {}, dailyUsageBuckets: [{ startDate: '2026-03-03', tokens }],
});

test('workspace usage expires without polling, and only reopening or refresh reads again', async t => {
  let reads = 0, now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const session = new UsageSession(async () => dailyUsage(++reads), () => {});
  session.observe(1);
  assert.equal(session.snapshot(owner, undefined, true, false).usage?.state, 'loading');
  await flush();
  const { usage, usageRevision } = session.snapshot(owner, undefined, false, false);
  assert.equal(usage?.state, 'ready');
  now += 299_999;
  session.observe(1);
  assert.deepEqual(session.snapshot(owner, usageRevision, true, false), {});
  now++;
  session.observe(1);
  assert.deepEqual(session.withdrawal(usageRevision), { usage: { state: 'expired' } });
  assert.deepEqual(session.snapshot(owner, usageRevision, false, false).usage, { state: 'expired' });
  assert.equal(reads, 1);
  assert.equal(session.snapshot(owner, undefined, true, false).usage?.state, 'loading');
  assert.equal(reads, 2);
  await flush();
  assert.deepEqual(session.withdrawal(usageRevision), { usage: { state: 'loading' } });
  session.observe(2);
  assert.equal(session.snapshot(owner, undefined, false, false).usage?.state, 'idle');
  assert.equal(reads, 2);
  session.snapshot(owner, undefined, false, true);
  await flush();
  session.snapshot(owner, undefined, false, true);
  assert.equal(reads, 3);
  now -= 1;
  session.observe(2);
  assert.deepEqual(session.snapshot(owner, undefined, false, false).usage, { state: 'expired' });
});

test('credentials changing during usage drop the late reply, including A to B to A', async () => {
  let published = 0;
  const signals: AbortSignal[] = [];
  const session = new UsageSession(async (_owner, signal) => {
    signals.push(signal);
    return dailyUsage(signals.length);
  }, () => { published++; });
  for (const member of ['A', 'B', 'A']) session.snapshot({ ...owner, member }, undefined, true, false);
  await flush();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, false]);
  assert.equal(published, 1);
  const view = session.snapshot({ ...owner, member: 'A' }, undefined, false, false).usage;
  assert.ok(view?.state === 'ready');
  assert.deepEqual(view.days, [{ startDate: '2026-03-03', tokens: 3 }]);
});
