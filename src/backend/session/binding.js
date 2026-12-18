import { validId, matches } from '../../contracts/binding.js'

// One registry per helper. A closed window ID may be reused, a revision may not.
export function createBindings() {
  const windows = new Map()
  let revision = 0

  function bind(window, thread) {
    if (!validId(window)) throw new TypeError('Missing window identity')
    const id = validId(thread) ? thread : null
    const previous = windows.get(window)
    if (previous?.view.thread === id) return previous.view

    const view = Object.freeze({ window, thread: id, viewRevision: ++revision })
    windows.set(window, { view, version: -1 })
    return view
  }

  function accept(sample) {
    const state = windows.get(sample?.window)
    if (!state || !matches(state.view, sample) || sample.version <= state.version) return false
    state.version = sample.version
    return true
  }

  return { bind, accept, drop: window => windows.delete(window) }
}
