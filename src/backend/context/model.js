import { count, positive } from '../../contracts/metrics.js'

export function calculateContext(usage, limit) {
  if (!count(usage?.total_tokens)) return null
  const { total_tokens:used, input_tokens:input, cached_input_tokens:reuse } = usage
  const capacity = positive(limit) ? limit : null
  const validCache = count(input) && count(reuse) && reuse <= input
  return {
    used, capacity,
    occupancy:capacity ? used * 100 / capacity : null,
    remaining:capacity ? Math.max(0, capacity - used) : null,
    cached:validCache ? reuse : null,
    fresh:validCache ? input - reuse : null,
    hitRate:validCache && input > 0 ? reuse * 100 / input : null
  }
}
