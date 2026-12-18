import { validId } from '../../contracts/binding.js'
import { count } from '../../contracts/metrics.js'
import { calculateContext } from './model.js'
import { contextView } from './view.js'

// Input is an ordered stream of normalized events for one binding.
// Recreate this controller on every view revision, even when returning to A.
export function createContext(thread) {
  let latest = null
  let model = null
  return {
    update(event) {
      if (!validId(thread) || event?.thread !== thread) return contextView(latest)
      if (event.type === 'reset' || event.type === 'compaction' || event.type === 'model-change') {
        latest = null
        model = null
      } else if (event.type === 'token_count') {
        if (validId(event.model)) {
          if (model !== null && model !== event.model) latest = null
          model = event.model
        }
        const usage = event.info?.last_token_usage
        if (count(usage?.total_tokens)) {
          latest = calculateContext(usage, event.info.model_context_window)
        }
      }
      return contextView(latest)
    }
  }
}
