import { createContext } from '../context/controller.js'
import { resolveSpeed } from '../speed/controller.js'
import { count, sessionSnapshot } from '../../contracts/metrics.js'
import { validId } from '../../contracts/binding.js'

// One instance per binding. Samples retain only the latest scoped measurements.
export function sessionMetrics(view, { read, clock }) {
  const thread = view.thread
  let cursor, context, scope, response, contextState, task
  let version = 0
  function reset() {
    cursor = scope = response = context = null
    contextState = createContext(thread)
  }
  reset()

  function consume(event) {
    if (event.type === 'compaction' || event.type === 'turn_aborted') {
      response = scope = null
      if (event.type === 'compaction') context = contextState.update({ thread, type:'compaction' })
      return
    }
    if (event.model && scope?.model && scope.model !== event.model) {
      context = contextState.update({ thread, type:'model-change' })
      response = null
    }
    if (event.type === 'task_started' || event.type === 'turn_context') {
      if (scope?.turn !== event.turn) response = null
      scope = { thread, turn:event.turn, model:event.model ?? scope?.model }
    } else if (event.type === 'token_count') {
      context = contextState.update({ ...event, thread, model:scope?.model })
    } else if (event.type === 'token_usage_record' && event.turn === scope?.turn) {
      if (event.model) scope.model = event.model
      response = event
    }
  }

  async function refresh(supplement) {
    if (!validId(thread)) return null
    task?.abort()
    task = new AbortController()
    const { signal } = task
    const seq = ++version
    try {
      const batch = await read(thread, cursor, signal)
      if (signal.aborted) return null
      if (batch.reset) reset()
      for (const event of batch.events) consume(event)
      cursor = batch.cursor
      let speed
      if (response && scope) {
        const duration = clock(thread, scope.turn)
        const same = supplement?.thread === thread && supplement.turn === scope.turn
          && supplement.request === response.response && supplement.viewRevision === view.viewRevision
          && supplement.window === view.window && supplement.model === scope.model
        const total = response.total ?? (same && count(supplement.turnOutput) ? supplement.turnOutput : null)
        speed = resolveSpeed({ scope,
          request:{ ...scope, request:response.response, outputTokens:response.output, status:'completed' },
          timing:same ? supplement : null,
          turn:{ ...scope, finalOutput:total }, clock:duration && { ...scope, ...duration } })
      }
      return sessionSnapshot(view, seq, context, speed)
    } catch {
      if (signal.aborted) return null
      reset()
      return sessionSnapshot(view, seq, null, null)
    }
  }
  return { refresh, stop() { task?.abort(); reset() } }
}
