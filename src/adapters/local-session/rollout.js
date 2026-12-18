import path from 'node:path'
import { open, realpath } from 'node:fs/promises'
import { validId } from '../../contracts/binding.js'
import { count } from '../../contracts/metrics.js'

function inside(root, file) {
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(file))
  return relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
}

function local(value) {
  if (typeof value !== 'string') return false
  return process.platform === 'win32' ? /^(?:\\\\\?\\)?[A-Za-z]:[\\/]/.test(value) : path.isAbsolute(value)
}

async function resolveRecord(root, file, thread) {
  if (!validId(thread) || !local(root) || !local(file) || !inside(root, file)) return null
  const [base, target] = await Promise.all([realpath(root), realpath(file)])
  if (!local(target) || !inside(base, target)) return null
  // Newer installations may add a second UUID after the thread ID.
  const name = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)?)\.jsonl$/.exec(path.basename(target))
  return name?.[1].split('_').includes(thread) ? target : null
}

function select(row, thread) {
  const p = row.payload
  if (!p || (p.thread_id && p.thread_id !== thread)) return null
  const type = row.type === 'event_msg' ? p.type : row.type
  switch (type) {
    case 'compacted':
    case 'context_compacted': return { type:'compaction' }
    case 'task_started':
    case 'turn_context':
    case 'task_complete':
    case 'turn_aborted': return { type, turn:p.turn_id, model:p.model }
    case 'token_count': {
      const usage = p.info?.last_token_usage
      if (!count(usage?.total_tokens)) return null
      const { total_tokens, input_tokens, cached_input_tokens } = usage
      return { type, info:{ model_context_window:p.info.model_context_window,
        last_token_usage:{ total_tokens, input_tokens, cached_input_tokens } } }
    }
    case 'token_usage_record':
      if (p.thread_id !== thread || !validId(p.turn_id) || !validId(p.response_id)) return null
      return { type, turn:p.turn_id, model:p.model, response:p.response_id,
        output:p.usage?.output_tokens, total:p.turn_token_usage?.output_tokens }
    default: return null
  }
}

// A cursor never contains raw lines. Commit only complete newline-terminated records.
export async function readRollout({ root, file, thread, cursor, signal }) {
  const target = await resolveRecord(root, file, thread)
  if (!target) throw Error('Unmatched record')
  const handle = await open(target, 'r')
  try {
    const stat = await handle.stat({ bigint:true })
    const key = [thread, target, stat.dev, stat.ino, stat.birthtimeNs].join('|')
    const size = Number(stat.size)
    const reset = cursor?.key !== key || cursor.offset > size
    let offset = reset ? 0 : cursor.offset
    let position = offset
    let tail = Buffer.alloc(0)
    const events = []
    while (position < size) {
      signal?.throwIfAborted()
      const block = Buffer.allocUnsafe(Math.min(65536, size - position))
      const { bytesRead } = await handle.read(block, 0, block.length, position)
      if (!bytesRead) throw Error('Record changed')
      position += bytesRead
      const data = Buffer.concat([tail, block.subarray(0, bytesRead)])
      let start = 0
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        const row = JSON.parse(data.toString('utf8', start, end))
        if (offset === 0) {
          if (row.type !== 'session_meta' || row.payload?.id !== thread) throw Error('Wrong thread')
        } else {
          const event = select(row, thread)
          if (event) events.push(event)
        }
        offset += end + 1 - start
        start = end + 1
      }
      tail = data.subarray(start)
    }
    if (!offset) throw Error('Missing record header')
    return { cursor:{ key, offset }, reset, events }
  } catch {
    throw Error('Record unavailable')
  } finally {
    await handle.close()
  }
}
