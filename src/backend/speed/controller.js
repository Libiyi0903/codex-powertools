import { validId } from '../../contracts/binding.js'
import { count } from '../../contracts/metrics.js'
import { requestRate, turnRate } from './model.js'
import { speedView } from './view.js'

function sameTurn(a, b) {
  return validId(a?.thread) && validId(a?.turn)
    && a.thread === b?.thread && a.turn === b?.turn && a.model === b.model
}

// Deliberately stateless: an invalidated sample cannot inherit an earlier duration.
// The caller supplies the latest request and/or complete turn within the current binding.
export function resolveSpeed({ scope, request, timing, turn, clock } = {}) {
  if (!scope || scope.interrupted || scope.compacted || scope.reset || scope.modelChanged) {
    return speedView(null)
  }
  if (sameTurn(scope, request) && sameTurn(request, timing)
      && validId(request.request) && request.request === timing.request
      && request.status === 'completed') {
    const rate = requestRate(request.outputTokens, timing)
    if (rate) return speedView(rate)
  }
  if (!sameTurn(scope, turn) || !sameTurn(turn, clock) || clock.status !== 'completed'
      || turn.reset || turn.interrupted) return speedView(null)

  // A partial request count is never a substitute for a final turn total.
  let output = turn.finalOutput
  if (output == null && turn.continuous === true && count(turn.start) && count(turn.end)) {
    output = turn.end - turn.start
  }
  return speedView(turnRate(output, clock.durationMs))
}
