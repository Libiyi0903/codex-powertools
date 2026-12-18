import { matches, validId } from './binding.js'

export const count = n => Number.isSafeInteger(n) && n >= 0
export const positive = n => count(n) && n > 0
export const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
export const timestamp = ms => count(ms) && ms <= 8640000000000000

const optional = (value, valid) => valid(value) ? value : null
function empty(card) {
  return { status:card?.status === 'loading' ? 'loading' : 'unavailable' }
}

// Construct new display objects. Never spread source records or transport errors.
export function contextCard(card) {
  if (card?.status !== 'ready' || !count(card.used)) return empty(card)
  const capacity = optional(card.capacity, positive)
  return {
    status:'ready', used:card.used, capacity,
    occupancy:capacity && Number.isFinite(card.occupancy) && card.occupancy >= 0 ? card.occupancy : null,
    remaining:capacity ? optional(card.remaining, count) : null,
    cached:optional(card.cached, count), fresh:optional(card.fresh, count),
    hitRate:optional(card.hitRate, percent)
  }
}

export function speedCard(card) {
  if (card?.status !== 'ready' || card.unit !== 'tok/s'
    || !['generation','request','turn'].includes(card.mode)
    || !Number.isFinite(card.value) || card.value < 0
    || !positive(card.output) || !positive(card.elapsedMs)) return empty(card)
  return { status:'ready', mode:card.mode, value:card.value,
    output:card.output, elapsedMs:card.elapsedMs, unit:'tok/s' }
}

function quotaWindow(w) {
  if (!positive(w?.minutes) || !percent(w.remaining)) return null
  const resetMs = optional(w.resetMs, timestamp)
  const leftMs = resetMs == null ? null : optional(w.leftMs, count)
  const reference = w.minutes === 10080 && leftMs > 0 ? optional(w.reference, percent) : null
  const delta = reference !== null && Number.isFinite(w.delta) && Math.abs(w.delta) <= 100
    ? w.delta : null
  return { minutes:w.minutes, remaining:w.remaining, resetMs, leftMs, reference, delta }
}

export function quotaCard(card) {
  if (!['ready','stale'].includes(card?.status) || !timestamp(card.sampledAt)
      || !Array.isArray(card.windows)) return empty(card)
  const windows = card.windows.map(quotaWindow).filter(Boolean)
  if (!windows.length) return empty(card)
  return { status:card.status, sampledAt:card.sampledAt, windows }
}

// Identity and ordering are internal. Only the nested display data crosses the UI boundary.
export function sessionSnapshot(view, version, context, speed) {
  if (!validId(view?.window) || !positive(view?.viewRevision)) return null
  const sample = { type:'usage', window:view.window, thread:view.thread,
    viewRevision:view.viewRevision, version }
  if (!matches(view, sample)) return null
  return { ...sample, display:{ context:contextCard(context), speed:speedCard(speed) } }
}

export function quotaSnapshot(accountRevision, category, sequence, card) {
  if (!positive(accountRevision) || !validId(category) || !count(sequence)) return null
  return { type:'quota', accountRevision, category, sequence, display:quotaCard(card) }
}
