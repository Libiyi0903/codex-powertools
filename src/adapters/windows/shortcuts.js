// Operates on verified, already parsed link snapshots. No .lnk file I/O.
// The Windows adapter must preserve original quoting and verify the link on disk.
const flag = '--remote-debugging-port'

function eligible(link) {
  return link?.valid === true && link.targetVerified === true
    && typeof link.id === 'string' && link.id.trim().length > 0
    && typeof link.target === 'string' && link.target.trim().length > 0
    && Array.isArray(link.args) && link.args.every(arg => typeof arg === 'string')
}

export function planShortcut(link, port) {
  if (!eligible(link) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { action: 'skip' }
  }
  const option = flag + '=' + port
  const debugArgs = link.args.filter(arg => /^--remote-debugging-/i.test(arg))
  if (link.args.includes('--')) return { action: 'skip' }
  if (debugArgs.length) {
    return { action: debugArgs.length === 1 && debugArgs[0] === option ? 'keep' : 'skip' }
  }
  const before = Object.freeze([...link.args])
  const after = Object.freeze([...before, option])
  const change = Object.freeze({ id: link.id, target: link.target, before, after })
  return { action: 'append', change }
}

export function restoreShortcut(current, change) {
  if (!eligible(current) || !change || current.id !== change.id || current.target !== change.target
      || current.args.length !== change.after.length
      || !current.args.every((arg, i) => arg === change.after[i])) return null
  return [...change.before]
}
