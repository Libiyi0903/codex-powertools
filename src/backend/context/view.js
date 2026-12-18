import { contextCard } from '../../contracts/metrics.js'

export function contextView(values) {
  return contextCard(values && { status:'ready', ...values })
}
