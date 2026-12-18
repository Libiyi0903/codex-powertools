import { sessionIndex } from '../adapters/local-session/index-reader.js'
import { readRollout } from '../adapters/local-session/rollout.js'
import { sessionMetrics } from '../backend/session/metrics.js'
import { createRateReader } from '../adapters/app-server/rate-limits.js'
import { createQuotaController } from '../backend/quota/controller.js'

const systemClock = {
  now:() => Date.now(),
  everySecond(callback) {
    const timer = setInterval(callback, 1000)
    return () => clearInterval(timer)
  }
}

export function createLocalSession(local) {
  const index = sessionIndex(local)
  return view => sessionMetrics(view, {
    read:(thread, cursor, signal) => readRollout({
      root:local.root, file:index.locate(thread), thread, cursor, signal
    }),
    clock:index.clock
  })
}
export function createMetrics({ identity, transport, local, clock = systemClock, category = 'codex' }) {
  const quota = createQuotaController({ identity, clock, category, read:createRateReader(transport) })
  return { quota, session:local && createLocalSession(local) }
}
