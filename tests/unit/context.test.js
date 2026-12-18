import test from 'node:test'
import assert from 'node:assert/strict'
import { createContext } from '../../src/backend/context/controller.js'

function record(used = 80000, capacity = 200000, input = 60000, cached = 45000) {
  return { type:'token_count', thread:'A', model:'m1', info:{
    model_context_window:capacity, total_token_usage:{ total_tokens:900000 },
    last_token_usage:{ total_tokens:used, input_tokens:input, cached_input_tokens:cached }
  } }
}
test('latest sample controls occupancy and reuse, never thread totals', () => {
  const c = createContext('A')
  assert.deepEqual(c.update(record()), { status:'ready', used:80000, capacity:200000,
    remaining:120000, occupancy:40, cached:45000, hitRate:75, fresh:15000 })
  assert.equal(c.update(record(300000)).occupancy, 150)
  assert.equal(c.update(record(300000)).remaining, 0)
})
test('missing capacity and invalid cache fields degrade separately', () => {
  const c = createContext('A')
  c.update(record())
  for (const limit of [0, null, -1, NaN]) {
    const value = c.update(record(12, limit, 2, 3))
    assert.equal(value.used, 12)
    for (const key of ['occupancy','remaining','cached','hitRate','fresh']) assert.equal(value[key], null)
  }
  assert.equal(c.update(record(20, 100, 20, -1)).occupancy, 20)
})
test('valid zeros survive, zero denominators do not become percentages', () => {
  const card = createContext('A').update(record(0, 100, 0, 0))
  assert.equal(card.occupancy, 0)
  assert.equal(card.hitRate, null)
  assert.equal(card.cached, 0)
  assert.equal(card.fresh, 0)
})
test('compaction and model changes invalidate even a previously valid sample', () => {
  const c = createContext('A')
  c.update(record())
  assert.equal(c.update({ ...record(5), thread:'B' }).used, 80000)
  assert.equal(c.update({ type:'token_count', thread:'A', info:null }).used, 80000)
  assert.equal(c.update({ type:'compaction', thread:'A' }).status, 'unavailable')
  c.update(record())
  assert.equal(c.update({ ...record(), model:'m2', info:null }).status, 'unavailable')
  assert.equal(c.update({ ...record(25, 100), model:'m2' }).occupancy, 25)
})
