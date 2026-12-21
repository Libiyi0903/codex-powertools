import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { LocalSession } from '../../src/backend/overview/local-usage-controller.ts';
import type { LocalView } from '../../src/contracts/local-usage.ts';

const owner = { binding: 'workspace', member: 'member' };
function ready(): LocalView {
  return { state: 'ready', checkedAt: Date.now(), priceDate: 'test', partial: false, ranges: {} };
}

test('reopen uses memory, auto refresh keeps the prior snapshot, idle workers and failed reads release the cache', async t => {
  let now = new Date(2026, 11, 21, 12).getTime();
  t.mock.method(Date, 'now', () => now);
  let opens = 0, reads = 0, closes = 0, changed = 0;
  const session = new LocalSession(() => {
    opens++;
    return {
      async read() { return ++reads === 4 ? { state: 'unavailable' } : ready(); },
      close() { closes++; },
    };
  }, () => changed++);
  t.after(() => session.clear());
  session.observe(1);
  const snapshot = (known?: number, request = false) => session.snapshot(owner, known, request);
  assert.equal(snapshot().local?.state, 'loading');
  await flush();
  const v = snapshot();
  assert.equal(v.local?.state, 'ready');
  assert.equal(snapshot().local?.state, 'ready');
  now += 59999;
  assert.deepEqual(snapshot(v.localRevision), {});
  assert.equal(reads, 1);
  now++;
  assert.deepEqual(snapshot(v.localRevision), {});
  assert.equal(reads, 2);
  await flush();
  assert.equal(snapshot(v.localRevision).local?.state, 'ready');
  assert.equal(snapshot(undefined, true).local?.state, 'ready');
  await flush();
  assert.equal(snapshot(undefined, true).local?.state, 'ready');
  assert.equal(reads, 3);
  now += 2500;
  snapshot(undefined, true);
  await flush();
  assert.equal(snapshot().local?.state, 'unavailable');
  assert.deepEqual([opens, reads, closes, changed], [1, 4, 1, 4]);
  now += 60_000;
  assert.equal(snapshot().local?.state, 'unavailable');
  snapshot(undefined, true);
  await flush();
  const fresh = snapshot();
  assert.equal(fresh.local?.state, 'ready');
  now += 300_001;
  session.observe(1);
  assert.equal(session.withdrawal(fresh.localRevision)?.local.state, 'identity');
  assert.deepEqual([opens, reads, closes, changed], [2, 5, 2, 5]);
});

test('watchdog kills a hung reader and ignores late completion even after a retry or an identity change', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const jobs = Array.from({ length: 3 }, () => Promise.withResolvers<LocalView>());
  let reads = 0, closes = 0, changed = 0;
  const session = new LocalSession(() => ({
    read: () => jobs[reads++]!.promise,
    close() { closes++; },
  }), () => changed++);
  session.observe(1);
  assert.equal(session.snapshot(owner, undefined, false).local?.state, 'loading');
  t.mock.timers.tick(60_000);
  assert.equal(session.snapshot(owner, undefined, false).local?.state, 'failed');
  assert.equal(session.snapshot(owner, undefined, true).local?.state, 'loading');
  jobs[0]!.resolve(ready());
  await flush();
  assert.equal(session.snapshot(owner, undefined, false).local?.state, 'loading');
  session.observe(2);
  jobs[1]!.resolve(ready());
  await flush();
  assert.equal(session.snapshot(owner, undefined, false).local?.state, 'loading');
  assert.equal(session.snapshot({ binding: owner.binding }, undefined, false).local?.state, 'identity');
  jobs[2]!.resolve(ready());
  await flush();
  assert.deepEqual([reads, closes, changed], [3, 3, 1]);
});
