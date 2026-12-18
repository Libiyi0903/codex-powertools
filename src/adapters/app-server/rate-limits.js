import { positive, percent, timestamp } from '../../contracts/metrics.js'
import { validId } from '../../contracts/binding.js'

function parseWindow(raw) {
  if (!positive(raw?.windowDurationMins) || !percent(raw.usedPercent)) return null
  // The wire format uses Unix seconds. Millisecond inputs must not become distant dates.
  const seconds = raw.resetsAt
  const resetMs = timestamp(seconds) && seconds < 1e11 ? seconds * 1000 : null
  return { minutes:raw.windowDurationMins, used:raw.usedPercent, resetMs }
}

export function parseRateLimits(result, category) {
  if (!validId(category)) return []
  const byId = result?.rateLimitsByLimitId
  const specified = byId != null && Object.hasOwn(byId, category)
  const raw = specified ? byId[category] : result?.rateLimits
  if (!raw || (raw.limitId ?? (specified ? category : 'codex')) !== category) return []
  return [raw.primary, raw.secondary].map(parseWindow).filter(Boolean)
}

// The injected transport must attest the account separately from the RPC result.
// Never trust the page, conversation owner or the requested account as evidence.
export function createRateReader(transport) {
  return async function read({ account, category, signal }) {
    if (!validId(account) || !validId(category) || signal.aborted) return { kind:'unverified' }
    try {
      const reply = await transport.request('account/rateLimits/read', {}, { signal })
      if (signal.aborted || reply?.verifiedAccount !== account) return { kind:'unverified' }
      const windows = parseRateLimits(reply.result, category)
      return windows.length ? { kind:'ok', windows } : { kind:'failed' }
    } catch {
      return { kind:'failed' }
    }
  }
}
