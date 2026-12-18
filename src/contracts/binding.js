// IDs are opaque. Never infer a thread from title, focus time or other windows.
export function validId(value) {
  return typeof value === 'string' && value.length > 0 && !/\s/.test(value)
}

export function matches(view, sample) {
  return view != null && validId(view.thread) && sample?.type === 'usage'
    && sample.window === view.window && sample.thread === view.thread
    && sample.viewRevision === view.viewRevision
    && Number.isSafeInteger(sample.version) && sample.version >= 0
}
