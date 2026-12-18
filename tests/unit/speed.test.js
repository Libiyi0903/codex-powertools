import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSpeed } from '../../src/backend/speed/controller.js'

const scope = { thread:'A', turn:'T', model:'m' }
const request = { ...scope, request:'R', outputTokens:500, status:'completed' }
const timing = { ...scope, request:'R', streamingMs:5000, durationMs:10000 }
const turn = { ...scope, start:1200, end:1700, continuous:true }
const clock = { ...scope, durationMs:10000, status:'completed' }
const read = (patch, outputTokens = 500) => resolveSpeed({
  scope, request:{ ...request, outputTokens }, timing:{ ...timing, ...patch }
})
test('same-request generation, whole request and buffered tail', () => {
  assert.deepEqual(read({}), { status:'ready', mode:'generation', value:100, unit:'tok/s',
    output:500, elapsedMs:5000 })
  for (const streamingMs of [null, 500, 11000]) {
    const card = read({ streamingMs })
    assert.equal(card.mode, 'request')
    assert.equal(card.value, 50)
  }
  assert.equal(read({ streamingMs:300, durationMs:null, ttftMs:700 }, 12).value, 12)
})
test('stream cutoff boundaries and missing duration', () => {
  assert.equal(read({ streamingMs:499 }, 20).mode, 'request')
  assert.equal(read({ streamingMs:500 }, 20).mode, 'generation')
  assert.equal(read({ streamingMs:500 }, 19).mode, 'request')
  assert.equal(read({ streamingMs:600 }).mode, 'generation')
  assert.equal(read({ streamingMs:1500, durationMs:90000 }).mode, 'generation')
  assert.equal(read({ streamingMs:null, durationMs:0 }).status, 'unavailable')
  assert.equal(read({}, 0).status, 'unavailable')
})
test('mismatched identity cannot pair unrelated request output with timing', () => {
  for (const patch of [{ thread:'B' },{ request:'other' },{ model:'other' },{ turn:'other' }]) {
    assert.equal(read(patch).status, 'unavailable')
  }
})
test('multi-request turn uses only final turn output or continuous delta', () => {
  const args = { scope, request:{ ...request, outputTokens:12 }, turn, clock }
  assert.equal(resolveSpeed(args).mode, 'turn')
  assert.equal(resolveSpeed(args).value, 50)
  assert.equal(resolveSpeed({ ...args, turn:{ ...turn, finalOutput:123 } }).value, 12.3)
  for (const patch of [{ continuous:false },{ end:12 },{ reset:true },{ turn:'other' }]) {
    assert.equal(resolveSpeed({ ...args, turn:{ ...turn, ...patch } }).status, 'unavailable')
  }
  assert.equal(resolveSpeed({ ...args, clock:{ ...clock, status:'running' } }).status, 'unavailable')
})
test('no speed through invalidated scope', () => {
  for (const key of ['reset','compacted','interrupted','modelChanged']) {
    const value = resolveSpeed({ scope:{ ...scope, [key]:true }, request, timing, turn, clock })
    assert.equal(value.status,'unavailable')
  }
})
