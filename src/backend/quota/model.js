import { percent, positive, timestamp } from '../../contracts/metrics.js'
import { weeklyPace } from './weekly-pace.js'

export function quotaWindows(samples, now) {
  if (!timestamp(now) || !Array.isArray(samples)) return []
  return samples.filter(s => positive(s?.minutes) && percent(s.used)).map(s => {
    const remaining = 100 - s.used
    const resetMs = timestamp(s.resetMs) ? s.resetMs : null
    const leftMs = resetMs === null ? null : Math.max(0, resetMs - now)
    return { minutes:s.minutes, remaining, resetMs, leftMs,
      ...weeklyPace(s.minutes, leftMs, remaining) }
  }).sort((a,b) => a.minutes - b.minutes)
}
