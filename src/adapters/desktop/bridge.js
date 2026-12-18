// Page events are hints only. Window identity comes from the attached transport.
export function isQuotaRefresh(message) {
  return message?.type === 'quota.refresh' && Object.hasOwn(message, 'type')
    && !Array.isArray(message) && Object.keys(message).length === 1
}

export function isViewHint(message) {
  return message != null && typeof message === 'object' && !Array.isArray(message)
    && Object.hasOwn(message, 'type') && Object.keys(message).length === 1
    && (message.type === 'view.changed' || message.type === 'component.ready')
}
