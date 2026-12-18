import { validId } from '../../contracts/binding.js'
import { quotaSnapshot } from '../../contracts/metrics.js'
import { quotaView } from './view.js'

// One controller per limit category. All subscribers observe the same verified identity.
export function createQuotaController({ identity, read, clock, category }) {
  if (!validId(category)) throw new TypeError('Missing limit category')
  const listeners = new Set()
  let account = null
  let revision = 0
  let sequence = 0
  let pending = null
  let sample = null
  let lastReset = -1
  let unsubscribe, stopClock

  function currentAccount() {
    try {
      const id = identity.current()
      return validId(id) ? id : null
    } catch {
      return null
    }
  }

  function changeAccount(id) {
    const old = pending
    pending = null
    account = id
    sample = null
    lastReset = -1
    revision++
    sequence = 0
    old?.abort.abort()
  }

  function publish() {
    const display = quotaView(sample, clock.now(), Boolean(pending))
    const snapshot = quotaSnapshot(revision, category, ++sequence, display)
    for (const listener of listeners) {
      if (snapshot.accountRevision !== revision || snapshot.sequence !== sequence) break
      // A closing or faulty view must not corrupt or block another window.
      try {
        listener(structuredClone(snapshot))
      } catch {
        // Do not forward renderer exceptions, which may contain private payloads.
        continue
      }
    }
  }

  function syncIdentity() {
    if (!listeners.size) return false
    const id = currentAccount()
    if (id === account && revision > 0) return false
    changeAccount(id)
    if (account) startRead()
    else publish()
    return true
  }

  function refresh() {
    if (!listeners.size) return
    if (syncIdentity() || !account || pending) return pending?.done
    return startRead()
  }

  function startRead() {
    const abort = new AbortController()
    const job = { abort }
    pending = job
    job.done = (async () => {
      let result
      try {
        result = await read({ account, category, signal:abort.signal })
      } catch {
        result = { kind:'failed' }
      }
      // Do not trust cancellation alone. A transport can complete after a switch.
      if (pending !== job || syncIdentity()) return
      pending = null
      if (result.kind === 'ok') {
        sample = { windows:result.windows, sampledAt:clock.now() }
      } else if (result.kind === 'unverified') {
        sample = null
      } else if (sample) {
        sample.failed = true
      }
      publish()
    })()
    publish()
    return job.done
  }

  function tick() {
    if (syncIdentity() || !listeners.size || !sample) return
    const now = clock.now()
    const expired = sample.windows.filter(w => w.resetMs != null && w.resetMs <= now)
    if (!pending && expired.some(w => w.resetMs > lastReset)) {
      lastReset = Math.max(...expired.map(w => w.resetMs))
      refresh()
    } else {
      publish()
    }
  }

  function subscribe(listener) {
    const notify = snapshot => listener(snapshot)
    listeners.add(notify)
    if (listeners.size === 1) {
      unsubscribe = identity.subscribe(syncIdentity)
      stopClock = clock.everySecond(tick)
    }
    if (!syncIdentity()) publish()
    return () => {
      if (!listeners.delete(notify) || listeners.size) return
      changeAccount(null)
      try { unsubscribe() } finally { stopClock() }
    }
  }

  return { subscribe, refresh }
}
