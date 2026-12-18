import { validId } from '../../contracts/binding.js'

// Input comes from a trusted host adapter, never a page message.
// Real Codex selectors and proof of the visible thread remain unverified.
export function resolveComposer(snapshot) {
  const candidates = snapshot?.composers
  if (!Array.isArray(candidates)) return null
  const visible = candidates.filter(item => item?.visible === true && item.anchor?.isConnected === true)
  if (visible.length !== 1) return null
  const { anchor, verified, thread } = visible[0]
  return { anchor, thread: verified === true && validId(thread) ? thread : null }
}
