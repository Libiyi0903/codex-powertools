import test from 'node:test'
import assert from 'node:assert/strict'
import { createBindings } from '../../src/backend/session/binding.js'

function usage(view, version = 1) {
  return { ...view, type: 'usage', version }
}

test('no window or thread identity means no accepted reading', () => {
  const b = createBindings()
  assert.throws(() => b.bind(' ', 'A'), TypeError)
  for (const thread of [undefined, null, '', ' ', ' A', 0, {}]) {
    const view = b.bind('W', thread)
    assert.equal(view.thread, null)
    assert.equal(b.accept(usage(view)), false)
  }
})

test('A → B → A rejects both prior revisions even with a higher version', () => {
  const b = createBindings()
  const a = b.bind('W', 'A')
  const mid = b.bind('W', 'B')
  const current = b.bind('W', 'A')
  assert.ok(Object.isFrozen(current))
  assert.equal(b.accept(usage(a, 99)), false)
  assert.equal(b.accept(usage(mid, 100)), false)
  assert.equal(b.accept(usage(current, 0)), true)
})

test('a duplicate view does not reset the data version', () => {
  const b = createBindings()
  const view = b.bind('W', 'A')
  assert.equal(b.accept(usage(view, 2)), true)
  assert.equal(b.bind('W', 'A'), view)
  for (const v of [2, 1, null, '3', 3.5, Infinity, -1]) assert.equal(b.accept(usage(view, v)), false)
  assert.equal(b.accept(usage(view, 3)), true)
})

test('same thread in two windows has independent revisions and versions', () => {
  const b = createBindings()
  const first = b.bind('W1', 'A')
  const second = b.bind('W2', 'A')
  assert.equal(b.accept({ ...usage(first), window: 'W2' }), false)
  assert.ok(b.accept(usage(first)))
  assert.ok(b.accept(usage(second)))
  b.drop('W1')
  assert.ok(b.accept(usage(second, 2)))
})

test('unknown view, close and ID reuse invalidate pending results', () => {
  const b = createBindings()
  const initial = b.bind('W', 'A')
  b.bind('W', null)
  assert.equal(b.accept(usage(initial)), false)
  const next = b.bind('W', 'A')
  b.drop('W')
  assert.equal(b.accept(usage(next)), false)
  const last = b.bind('W', 'A')
  assert.equal(b.accept(usage(next)), false)
  assert.ok(b.accept(usage(last)))
})

test('background, unrelated and malformed messages cannot advance the version', () => {
  const b = createBindings()
  const view = b.bind('W', 'A')
  for (const patch of [{ thread:'child' }, { window:'other' }, { type:'quota' }, { viewRevision:null }]) {
    assert.equal(b.accept({ ...usage(view, 7), ...patch }), false)
  }
  assert.equal(b.accept(null), false)
  assert.ok(b.accept(usage(view)))
})
