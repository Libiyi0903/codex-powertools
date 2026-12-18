import test from 'node:test'
import assert from 'node:assert/strict'
import { createMetrics } from '../../src/bootstrap/metrics.js'

const start = Date.UTC(2026, 11, 1)
function reply(verifiedAccount, seconds = 2, usedPercent = 60) {
  return { verifiedAccount, result:{ rateLimits:{
    primary:{ windowDurationMins:10080, usedPercent, resetsAt:start / 1000 + seconds }
  } } }
}

function fixture(initial = 'X') {
  let account = initial
  let now = start
  const watchers = new Set()
  const timers = new Set()
  const calls = []
  const transport = { request(method, params, { signal }) {
    const deferred = Promise.withResolvers()
    calls.push({ ...deferred, signal })
    return deferred.promise
  } }
  const identity = {
    current:() => account,
    subscribe(fn) { watchers.add(fn); return () => watchers.delete(fn) }
  }
  const clock = {
    now:() => now,
    everySecond(fn) { timers.add(fn); return () => timers.delete(fn) }
  }
  const { quota } = createMetrics({ identity, transport, clock })
  const history = []
  const stop = quota.subscribe(s => history.push(s))
  return { quota, history, calls, stop, watchers, timers,
    latest:() => history.at(-1).display,
    change(id, notify = true) {
      account = id
      if (notify) for (const fn of watchers) fn()
    },
    tick() { now += 1000; for (const fn of timers) fn() }
  }
}
const flush = () => new Promise(resolve => setImmediate(resolve))

test('two subscribers share one in-flight read and release only on last exit', async () => {
  const f = fixture()
  const others = []
  const stopOther = f.quota.subscribe(s => others.push(s))
  assert.equal(f.quota.refresh(), f.quota.refresh())
  assert.equal(f.calls.length, 1)
  assert.equal(f.timers.size, 1)
  f.calls[0].resolve(reply('X'))
  await flush()
  assert.equal(f.latest().windows[0].remaining, 40)
  assert.deepEqual(others.at(-1).display, f.latest())
  f.stop()
  assert.equal(f.timers.size, 1)
  stopOther()
  stopOther()
  assert.equal(f.timers.size, 0)
  assert.equal(f.watchers.size, 0)
})
test('late X results cannot populate Y or a second X revision', async () => {
  const f = fixture()
  f.change('Y')
  assert.ok(f.calls[0].signal.aborted)
  assert.equal(f.latest().status, 'loading')
  f.calls[1].resolve(reply('Y', 10, 80))
  await flush()
  assert.equal(f.latest().windows[0].remaining, 20)
  f.change('X')
  f.calls[0].resolve(reply('X'))
  await flush()
  assert.equal(f.latest().status, 'loading')
  f.calls[2].resolve(reply('X', 12, 5))
  await flush()
  assert.equal(f.latest().windows[0].remaining, 95)
  f.change(null)
  assert.deepEqual(f.latest(), { status:'unavailable' })
  f.stop()
})
test('expiry triggers one attempt, failure stays stale, manual refresh recovers', async () => {
  const f = fixture()
  f.calls[0].resolve(reply('X'))
  await flush()
  f.tick()
  assert.equal(f.latest().windows[0].leftMs, 1000)
  f.tick()
  assert.equal(f.latest().status, 'stale')
  f.calls[1].reject(Error('offline'))
  await flush()
  f.tick()
  f.tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.latest().sampledAt, start)
  assert.equal(f.latest().windows[0].remaining, 40)
  const done = f.quota.refresh()
  f.calls[2].resolve(reply('X', 100, 1))
  await done
  assert.equal(f.latest().status, 'ready')
  assert.equal(f.latest().windows[0].remaining, 99)
  f.stop()
})
test('identity missing, transport account mismatch, and silent switch invalidate snapshots', async () => {
  const f = fixture(null)
  f.quota.refresh()
  assert.equal(f.calls.length, 0)
  f.change('X')
  f.calls[0].resolve(reply('X'))
  await flush()
  f.quota.refresh()
  f.calls[1].resolve(reply('Y'))
  await flush()
  assert.equal(f.latest().status, 'unavailable')
  f.quota.refresh()
  f.change('Y', false)
  f.calls[2].resolve(reply('X'))
  await flush()
  assert.equal(f.latest().status, 'loading')
  assert.equal(f.calls.length, 4)
  f.stop()
})
test('a broken or mutating subscriber cannot block or alter a sibling display', async () => {
  const f = fixture()
  const stopBroken = f.quota.subscribe(snapshot => {
    if (snapshot.display.windows) snapshot.display.windows[0].remaining = 99
    throw Error('SYNTHETIC_PRIVATE')
  })
  const good = []
  const stopGood = f.quota.subscribe(s => good.push(s.display))
  f.calls[0].resolve(reply('X'))
  await flush()
  assert.equal(good.at(-1).windows[0].remaining, 40)
  assert.equal(f.latest().windows[0].remaining, 40)
  f.change('Y')
  assert.deepEqual(good.at(-1), { status:'loading' })
  f.calls[1].reject(Error('offline'))
  await flush()
  assert.deepEqual(good.at(-1), { status:'unavailable' })
  stopBroken()
  stopGood()
  f.stop()
  assert.equal(f.timers.size, 0)
  assert.equal(f.watchers.size, 0)
})

test('last unsubscribe aborts and late delivery cannot update a new subscription', async () => {
  const f = fixture()
  f.stop()
  assert.ok(f.calls[0].signal.aborted)
  const fresh = []
  const stop = f.quota.subscribe(s => fresh.push(s))
  f.calls[0].resolve(reply('X'))
  await flush()
  assert.equal(fresh.at(-1).display.status, 'loading')
  assert.equal(f.calls.length, 2)
  stop()
  f.quota.refresh()
  assert.equal(f.calls.length, 2)
})
