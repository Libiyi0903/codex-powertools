import test from 'node:test'
import assert from 'node:assert/strict'
import { createDesktop } from '../../src/bootstrap/desktop.js'
import { sessionMetrics } from '../../src/backend/session/metrics.js'

test('one delivery per version, switching clears usage independently from quota', async () => {
  let last, subscriber, refreshes = 0
  const host = {
    window:'W', thread:'A', startup:{ enabled:true, hostVerified:true, ready:true },
    read() { return { composers:[{ visible:true, verified:true, anchor:{ isConnected:true }, thread:this.thread }] } },
    subscribe(fn) { this.emit = fn; return () => { this.emit = null } }
  }
  const metrics = {
    session:view => sessionMetrics(view, {
      read:async () => ({ reset:true, events:[
        { type:'task_started', turn:'T' },
        { type:'token_count', info:{ model_context_window:100, last_token_usage:{ total_tokens:40 } } },
        { type:'token_usage_record', turn:'T', response:'R', total:500 }
      ] }),
      clock:() => ({ status:'completed', durationMs:10000 })
    }),
    quota:{ subscribe(fn) { subscriber = fn; return () => { subscriber = null } }, refresh() { refreshes++ } }
  }
  const app = createDesktop(null, () => ({ render(a,s,d) { last = d }, remove() { last = null } }), metrics)
  const handle = app.connect(host)
  subscriber({ display:{ status:'ready' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(last.context.occupancy, 40)
  assert.equal(last.speed.value, 50)
  host.emit({ type:'quota.refresh', path:'blocked' })
  host.emit({ type:'quota.refresh' })
  assert.equal(refreshes, 1)
  host.thread = null
  host.emit({ type:'view.changed' })
  assert.equal(last.context, undefined)
  assert.equal(last.quota.status, 'ready')
  assert.equal(handle.view().thread, null)
  app.disable()
  assert.equal(last, null)
  assert.equal(subscriber, null)
})
