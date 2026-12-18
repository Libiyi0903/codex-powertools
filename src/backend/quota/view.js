import { quotaCard } from '../../contracts/metrics.js'
import { quotaWindows } from './model.js'

export function quotaView(sample, now, pending = false) {
  if (!sample) return { status:pending ? 'loading' : 'unavailable' }
  const windows = quotaWindows(sample.windows, now)
  const stale = sample.failed || windows.some(w => w.leftMs === 0)
  return quotaCard({ status:stale ? 'stale' : 'ready', sampledAt:sample.sampledAt, windows })
}
