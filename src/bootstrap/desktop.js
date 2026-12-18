import { createBindings } from '../backend/session/binding.js'
import { attachView } from '../adapters/desktop/lifecycle.js'
import { launchPolicy } from '../adapters/windows/launch-policy.js'
import { validId } from '../contracts/binding.js'
import { createToolbar } from '../frontend/shell/toolbar.js'

// Host connection and metric sources are injected. The page never imports Node adapters.
export function createDesktop(resources, makeToolbar = createToolbar, metrics) {
  const bindings = createBindings()
  const sessions = new Map()
  let enabled = true

  function connect(host) {
    if (!enabled || !validId(host?.window) || launchPolicy(host.startup) !== 'mount') return null
    const key = host.window
    const old = sessions.get(key)
    if (old?.host === host) return old.handle
    old?.handle.disconnect()

    const view = attachView(bindings, host, makeToolbar(host.document, resources, message => host.emit?.(message)), metrics)
    const handle = Object.freeze({
      view: view.view,
      deliver: view.deliver,
      update: view.update,
      disconnect() {
        if (sessions.get(key)?.handle !== handle) return
        sessions.delete(key)
        view.stop()
      }
    })
    sessions.set(key, { host, handle })
    return handle
  }

  function disable() {
    enabled = false
    const errors = []
    for (const { handle } of sessions.values()) {
      try { handle.disconnect() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Desktop cleanup failed')
  }

  return { connect, disable, enable() { enabled = true } }
}
