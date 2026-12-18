import test from 'node:test'
import assert from 'node:assert/strict'
import { createRateReader, parseRateLimits } from '../../src/adapters/app-server/rate-limits.js'

const primary = { usedPercent:60, windowDurationMins:10080, resetsAt:1800000000 }
const result = { rateLimits:{ primary, secondary:null } }
const args = { account:'X', category:'codex', signal:new AbortController().signal }

test('only the official quota method is requested, without user-supplied params', async () => {
  const calls = []
  const read = createRateReader({ request(...params) {
    calls.push(params)
    return { verifiedAccount:'X', result }
  } })
  assert.deepEqual(await read(args), { kind:'ok',
    windows:[{ minutes:10080, used:60, resetMs:1800000000000 }] })
  assert.deepEqual(calls, [['account/rateLimits/read', {}, { signal:args.signal }]])
})
test('select only the requested category and keep both real windows', () => {
  const secondary = { ...primary, windowDurationMins:300, usedPercent:0 }
  const response = { ...result, rateLimitsByLimitId:{ other:{ primary, secondary } } }
  assert.equal(parseRateLimits(response, 'codex').length, 1)
  assert.equal(parseRateLimits(response, 'other').length, 2)
  assert.deepEqual(parseRateLimits(response, 'unknown'), [])
  assert.deepEqual(parseRateLimits({ rateLimits:{ primary, limitId:'other' } }, 'codex'), [])
})
test('invalid windows fail individually, reset timestamps never accept milliseconds as seconds', () => {
  for (const patch of [{ windowDurationMins:null }, { windowDurationMins:0 }, { usedPercent:-1 },
    { usedPercent:101 },{ usedPercent:'2' }]) {
    assert.equal(parseRateLimits({ rateLimits:{ primary:{ ...primary, ...patch }, secondary:primary } },
      'codex').length, 1)
  }
  for (const resetsAt of [null, 1800000000000, '1800000000']) {
    assert.equal(parseRateLimits({ rateLimits:{ primary:{ ...primary, resetsAt } } },
      'codex')[0].resetMs, null)
  }
  assert.deepEqual(parseRateLimits(null, 'codex'), [])
})
test('identity mismatch and transport errors never expose raw responses', async () => {
  const other = createRateReader({ request:async () => ({ verifiedAccount:'Y', result }) })
  assert.deepEqual(await other(args), { kind:'unverified' })
  const failure = createRateReader({ request() { throw Error('PRIVATE') } })
  assert.deepEqual(await failure(args), { kind:'failed' })
})
