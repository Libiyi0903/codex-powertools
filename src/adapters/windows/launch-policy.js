// Pure decisions only. An unavailable composer is not a missing startup option.
export function launchPolicy(state) {
  if (state?.enabled !== true || state.hostVerified !== true) return 'skip'
  if (state.ready === true) return 'mount'
  if (state.ready !== false) return 'wait'
  if (state.entry === 'shortcut') return state.valid === true ? 'direct' : 'skip'
  if (state.entry !== 'package' || state.event !== 'cold-start'
      || state.cold !== true || state.restarted !== false
      || state.activeWork !== false || state.draft !== false
      || state.safeToClose !== true || state.handoffReady !== true) return 'skip'
  return 'request-normal-restart'
}
