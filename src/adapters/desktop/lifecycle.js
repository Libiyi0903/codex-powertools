import { resolveComposer } from './composer.js'
import { isQuotaRefresh, isViewHint } from './bridge.js'

export function attachView(bindings, host, toolbar, metrics) {
  const window = host.window
  let active = true
  let current = null
  let status = 'unavailable'
  let anchor = null
  let source, unsubscribeQuota
  let usage = {}
  let quota
  let reading = false

  function draw() {
    if (anchor) toolbar.render(anchor, status, { ...usage, quota })
    else toolbar.remove()
  }

  async function update(supplement) {
    if (!active || !source || reading) return
    const pending = source
    reading = true
    try {
      const sample = await pending.refresh(supplement)
      if (pending === source && sample) deliver(sample)
    } finally {
      if (pending === source) reading = false
    }
  }

  function refresh() {
    if (!active) return
    let composer
    try {
      composer = resolveComposer(host.read())
    } catch {
      // A failed read invalidates the previous identity immediately.
      composer = null
    }
    const view = bindings.bind(window, composer?.thread)
    const changed = view !== current
    if (changed) {
      source?.stop()
      source = view.thread ? metrics?.session?.(view) : null
      reading = false
      status = view.thread ? 'bound' : 'unavailable'
      usage = {}
    }
    current = view
    anchor = composer?.anchor
    draw()
    if (changed && source) void update()
  }

  const unsubscribe = host.subscribe(message => {
    if (isViewHint(message)) refresh()
    else if (isQuotaRefresh(message)) metrics?.quota?.refresh()
  })

  function stop() {
    if (!active) return
    active = false
    bindings.drop(window)
    current = null
    anchor = null
    source?.stop()
    source = null
    usage = {}
    quota = null
    unsubscribeQuota?.()
    try { unsubscribe() } finally {
      if (toolbar.dispose) toolbar.dispose()
      else toolbar.remove()
    }
  }

  try {
    refresh()
    unsubscribeQuota = metrics?.quota?.subscribe(snapshot => {
      if (!active) return
      quota = snapshot.display
      draw()
    })
  } catch (error) {
    stop()
    throw error
  }

  function deliver(sample) {
    if (!active || sample?.window !== window) return false
    refresh()
    if (!bindings.accept(sample)) return false
    status = 'matched'
    usage = sample.display ?? {}
    draw()
    return true
  }
  return { stop, view:() => current, deliver, update }
}
