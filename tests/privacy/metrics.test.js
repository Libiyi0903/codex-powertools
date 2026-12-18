import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionMetrics } from '../../src/backend/session/metrics.js'
import { isDesktopPage } from '../../src/adapters/desktop/cdp.js'

test('only application pages qualify and only metrics survive a read failure', async () => {
  const target = { type:'page', id:'ABC123', url:'app://-/index.html' }
  assert.ok(isDesktopPage(target))
  assert.ok(!isDesktopPage({ ...target, url:'https://example.org/' }))
  assert.ok(!isDesktopPage({ ...target, type:'worker' }))
  const thread = 'SYNTHETIC_PRIVATE'
  let failed = false
  const session = sessionMetrics({ window:'W', thread, viewRevision:1 }, {
    read:async () => {
      if (failed) throw Error(thread)
      return { events:[{ type:'token_count', body:thread,
        info:{ last_token_usage:{ total_tokens:4, text:thread }, model_context_window:10 } }] }
    }
  })
  const first = await session.refresh()
  assert.equal(first.display.context.occupancy, 40)
  assert.ok(!JSON.stringify(first.display).includes(thread))
  failed = true
  const last = await session.refresh()
  assert.equal(last.display.context.status, 'unavailable')
  assert.ok(!JSON.stringify(last.display).includes(thread))
  session.stop()
})
