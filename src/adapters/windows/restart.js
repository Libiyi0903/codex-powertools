import { launchPolicy } from './launch-policy.js'
import { validId } from '../../contracts/binding.js'

// Offline handoff model. The caller supplies a common, atomic claim per cold chain.
// No OS process handles, exit commands or real restart actions.
export function simulateHandoff(state, claim, outcome) {
  if (launchPolicy(state) !== 'request-normal-restart' || !validId(state.chain)) return 'skip'
  // Consume before the first attempt, even if the normal exit is refused.
  if (claim(state.chain) !== true) return 'skip'
  if (outcome?.normalExit !== true) return 'exit-stopped'
  if (outcome.reopened !== true) return 'reopen-failed'
  if (outcome.successorVerified !== true || outcome.ready !== true) return 'unavailable'
  return 'mount'
}
