import { count, positive } from '../../contracts/metrics.js'

function rate(mode, output, elapsedMs) {
  if (!positive(output) || !positive(elapsedMs)) return null
  return { mode, output, elapsedMs, value:Number((output * 1000 / elapsedMs).toFixed(1)) }
}

export function requestRate(output, { streamingMs, durationMs, ttftMs }) {
  const stream = positive(streamingMs) ? streamingMs : null
  const full = positive(durationMs) ? durationMs
    : stream && count(ttftMs) ? ttftMs + stream : null
  const buffered = full && stream < 1500 && stream < full * 0.06 && output >= 500
  if (stream >= 500 && output >= 20 && !buffered && (!full || stream <= full)) {
    return rate('generation', output, stream)
  }
  return rate('request', output, full)
}

export function turnRate(output, durationMs) {
  return rate('turn', output, durationMs)
}
