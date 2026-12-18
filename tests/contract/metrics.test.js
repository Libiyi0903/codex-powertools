import test from 'node:test'
import assert from 'node:assert/strict'
import { contextCard, speedCard, quotaCard, sessionSnapshot, quotaSnapshot } from '../../src/contracts/metrics.js'

const secret = 'PRIVATE_FIXTURE'
const view = { window:'W', thread:secret, viewRevision:1 }
const speed = { status:'ready', mode:'turn', value:1.2, output:12, elapsedMs:10000, unit:'tok/s' }
const quota = { status:'ready', sampledAt:0, windows:[{ minutes:30, remaining:0 }] }

test('only allowlisted fields reach the display, including nested windows', () => {
  const session = sessionSnapshot(view, 0, { status:'ready', used:0, text:secret }, { ...speed, path:secret })
  const account = quotaSnapshot(1, secret, 0, { ...quota, windows:[{ ...quota.windows[0], id:secret }] })
  assert.equal(session.display.context.used, 0)
  assert.equal(account.display.windows[0].remaining, 0)
  assert.ok(!JSON.stringify([session.display,account.display]).includes(secret))
})

test('invalid identities and ordering are rejected', () => {
  assert.equal(sessionSnapshot({ ...view, thread:null }, 0), null)
  assert.equal(sessionSnapshot(view, -1), null)
  assert.equal(quotaSnapshot(0, 'codex', 0, quota), null)
  assert.equal(quotaSnapshot(1, ' ', 0, quota), null)
})
test('invalid values, units and enums fail closed', () => {
  for (const value of [-1, Infinity, NaN, '1', null]) {
    assert.equal(contextCard({ status:'ready', used:value }).status, 'unavailable')
    assert.equal(speedCard({ ...speed, value }).status, 'unavailable')
  }
  for (const patch of [{ unit:'tok/ms' },{ mode:'unknown' },{ elapsedMs:0 }]) {
    assert.equal(speedCard({ ...speed, ...patch }).status, 'unavailable')
  }
  assert.equal(quotaCard({ ...quota, status:'unexpected' }).status, 'unavailable')
  assert.equal(quotaCard({ ...quota, sampledAt:null }).status, 'unavailable')
  assert.deepEqual(contextCard({ status:'loading', used:100 }), { status:'loading' })
})
