import { DatabaseSync } from 'node:sqlite'
import { validId } from '../../contracts/binding.js'

function one(file, sql, ...ids) {
  if (!file || !ids.every(validId)) return null
  let db
  try {
    db = new DatabaseSync(file, { readOnly:true })
    db.exec('PRAGMA query_only=ON')
    return db.prepare(sql).get(...ids) ?? null
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export function sessionIndex({ state, history }) {
  return {
    locate(thread) {
      return one(state, 'SELECT rollout_path FROM threads WHERE id=?', thread)?.rollout_path ?? null
    },
    clock(thread, turn) {
      const row = one(history,
        'SELECT status, duration_ms FROM thread_turns WHERE thread_id=? AND turn_id=?', thread, turn)
      return row && { status:row.status, durationMs:row.duration_ms }
    }
  }
}
