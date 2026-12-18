import { speedCard } from '../../contracts/metrics.js'

export function speedView(rate) {
  return speedCard(rate && { status:'ready', unit:'tok/s', ...rate })
}
