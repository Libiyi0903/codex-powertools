import test from 'node:test'
import assert from 'node:assert/strict'
import { createDesktop } from '../../src/bootstrap/desktop.js'

function fixture(window = 'W', thread = 'A') {
  const listeners = new Set()
  const composer = { visible:true, verified:true, thread, anchor:{ isConnected:true } }
  return {
    window, listeners, composer, document:{},
    startup:{ enabled:true, hostVerified:true, ready:true },
    read: () => ({ composers:[composer] }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(message = { type:'view.changed' }) { for (const fn of listeners) fn(message) }
  }
}
function desktop() {
  return createDesktop(null, doc => ({
    render(anchor, status) { doc.marker = { anchor, status } },
    remove() { delete doc.marker }
  }))
}
const usage = (view, version = 1) => ({ ...view, version, type:'usage' })

test('empty homepage is unavailable, A → B → A clears on each switch and drops stale samples', () => {
  const app = desktop()
  const h = fixture('W', null)
  const session = app.connect(h)
  assert.equal(h.document.marker.status, 'unavailable')
  h.composer.thread = 'A'
  h.emit()
  const a = session.view()
  assert.ok(session.deliver(usage(a)))
  assert.equal(h.document.marker.status, 'matched')
  h.composer.thread = 'B'
  h.emit()
  const b = session.view()
  assert.equal(h.document.marker.status, 'bound')
  h.composer.thread = 'A'
  h.emit()
  assert.equal(session.deliver(usage(b)), false)
  assert.equal(session.deliver(usage(a)), false)
  assert.ok(session.deliver(usage(session.view())))
  h.composer.verified = false
  h.emit()
  assert.equal(h.document.marker.status, 'unavailable')
})

test('two distinct windows reject cross-delivery, background and duplicate results', () => {
  const app = desktop()
  const h1 = fixture('W1')
  const h2 = fixture('W2', 'B')
  const a = app.connect(h1)
  const b = app.connect(h2)
  assert.equal(a.deliver(usage(b.view())), false)
  assert.equal(b.deliver({ ...usage(b.view()), thread:'agent' }), false)
  assert.ok(b.deliver(usage(b.view())))
  assert.equal(b.deliver(usage(b.view())), false)
  assert.equal(h1.document.marker.status, 'bound')
  assert.equal(h2.document.marker.status, 'matched')
})

test('unknown page messages and supplied identities or file paths have no effect', () => {
  const h = fixture()
  const session = desktop().connect(h)
  const before = session.view()
  h.composer.thread = 'B'
  for (const message of [null, {type:'run'}, {type:'view.changed',thread:'C'},
    {type:'component.ready',path:'private'}, {type:'quota.refresh'}]) h.emit(message)
  assert.equal(session.view(), before)
  // Recheck the host before publishing even if the legitimate notification was missed.
  assert.equal(session.deliver(usage(before)), false)
  assert.equal(session.view().thread, 'B')
})

test('ambiguous, detached and unreadable composers invalidate a previous binding', () => {
  const h = fixture()
  const session = desktop().connect(h)
  const first = session.view()
  h.read = () => ({ composers:[h.composer, h.composer] })
  h.emit()
  assert.equal(h.document.marker, undefined)
  assert.equal(session.view().thread, null)
  h.read = () => { throw Error('fixture') }
  h.emit()
  assert.equal(session.deliver(usage(first)), false)
  h.read = () => ({ composers:[h.composer] })
  h.composer.anchor.isConnected = false
  h.emit()
  assert.equal(h.document.marker, undefined)
  h.composer.anchor = { isConnected:true }
  h.emit({ type:'component.ready' })
  assert.notEqual(session.view().viewRevision, first.viewRevision)
})

test('reconnect and reload reject old callbacks and reused window IDs', () => {
  const app = desktop()
  const h = fixture()
  const first = app.connect(h)
  assert.equal(app.connect(h), first)
  assert.equal(h.listeners.size, 1)
  const [late] = h.listeners
  const old = usage(first.view())
  const next = fixture()
  const second = app.connect(next)
  first.disconnect()
  late({ type:'view.changed' })
  assert.equal(h.listeners.size, 0)
  assert.equal(h.document.marker, undefined)
  assert.equal(first.deliver(old), false)
  assert.equal(second.deliver(old), false)
  assert.ok(second.deliver(usage(second.view())))
  second.disconnect()
  assert.equal(next.listeners.size, 0)
  assert.equal(next.document.marker, undefined)
})

test('disable removes both views, blocks late events and re-enables once', () => {
  const app = desktop()
  const h = fixture()
  const other = fixture('W2')
  const first = app.connect(h)
  const prev = usage(first.view())
  app.connect(other)
  app.disable()
  app.disable()
  assert.equal(app.connect(h), null)
  assert.equal(first.deliver(prev), false)
  assert.equal(first.view(), null)
  for (const host of [h,other]) {
    assert.equal(host.listeners.size, 0)
    assert.equal(host.document.marker, undefined)
  }
  app.enable()
  const second = app.connect(h)
  assert.equal(second.deliver(prev), false)
  assert.equal(h.listeners.size, 1)
})

test('a failing unsubscribe does not prevent cleanup of another window', () => {
  const app = desktop()
  const a = fixture()
  const b = fixture('W2')
  a.subscribe = () => () => { throw Error('fixture') }
  app.connect(a)
  app.connect(b)
  assert.throws(app.disable, AggregateError)
  assert.equal(a.document.marker, undefined)
  assert.equal(b.document.marker, undefined)
  assert.equal(b.listeners.size, 0)
})

test('no ready verified host means no subscriptions or mounting', () => {
  const app = desktop()
  for (const patch of [{ ready:false },{ ready:undefined },{ hostVerified:false },{ enabled:false }]) {
    const h = fixture()
    Object.assign(h.startup, patch)
    assert.equal(app.connect(h), null)
    assert.equal(h.listeners.size, 0)
    assert.equal(h.document.marker, undefined)
  }
})
