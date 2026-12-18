import test from 'node:test'
import assert from 'node:assert/strict'
import { quotaView } from '../../src/backend/quota/view.js'

const now = Date.UTC(2026, 11, 31, 23, 59, 59)
const day = 86400000
const weekly = { minutes:10080, used:60, resetMs:now + 3.5 * day }
const show = (...windows) => quotaView({ windows, sampledAt:now }, now)

test('half-week reference and ten percentage point gap', () => {
  assert.deepEqual(show(weekly).windows, [{ minutes:10080, remaining:40, leftMs:3.5 * day,
    resetMs:weekly.resetMs, reference:50, delta:-10 }])
})
test('sort by actual duration with no weekly hint for other windows', () => {
  const [short, long] = show(weekly, { minutes:300, used:100, resetMs:now + 2000 }).windows
  assert.equal(short.minutes, 300)
  assert.equal(short.remaining, 0)
  assert.equal(short.reference, null)
  assert.equal(long.minutes, 10080)
  assert.equal(show({ ...weekly, used:0 }).windows[0].remaining, 100)
  assert.equal(show({ ...weekly, used:101 }).status, 'unavailable')
})
test('cross-year countdown never resets an expired window to full', () => {
  const sample = { windows:[{ ...weekly, resetMs:now + 2000 }], sampledAt:now }
  assert.equal(quotaView(sample, now + 1000).windows[0].leftMs, 1000)
  const expired = quotaView(sample, now + 3000)
  assert.equal(expired.status, 'stale')
  assert.equal(expired.windows[0].leftMs, 0)
  assert.equal(expired.windows[0].remaining, 40)
  assert.equal(expired.windows[0].reference, null)
})
test('invalid reset or duration cannot create a fictitious weekly reference', () => {
  assert.equal(show({ ...weekly, resetMs:null }).windows[0].leftMs, null)
  assert.equal(show({ ...weekly, resetMs:now + 8 * day }).windows[0].reference, null)
  assert.equal(show({ ...weekly, minutes:null }).status, 'unavailable')
  assert.equal(quotaView(null, now, true).status, 'loading')
})
