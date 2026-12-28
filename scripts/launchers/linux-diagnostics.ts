// Shared with the Windows status reader. Keep this vocabulary closed both at
// capture and at display time. Never serialize page values or exception text.
const stages = ['initial', 'preflight', 'commit', 'prepare', 'mount', 'restore'] as const;
const phases = ['waiting', 'mounted', 'busy', 'swapping', 'updated', 'rejected', 'recovered', 'failed', 'offline'] as const;
const reasons = [
  'offer-changed', 'browser', 'window-set', 'navigation', 'surface', 'ownership', 'panel',
  'attachment', 'approval', 'popup', 'popup-menu', 'popup-dialog', 'popup-popover', 'popup-preview',
  'popup-native', 'popup-preview-unanchored',
  'no-composer', 'draft', 'draft-inactive', 'draft-preview', 'draft-node',
  'field', 'registry', 'subscription',
  'cloud-timeout', 'cloud-status', 'work', 'thread-list', 'thread-status', 'active-thread',
  'dot', 'input', 'activity-busy', 'activity-unknown', 'stability', 'old-worker', 'new-worker',
  'accept', 'recovery',
] as const;
export type Stage = typeof stages[number];
export type Phase = typeof phases[number];
export type Reason = typeof reasons[number];
export type Detail = { stage: Stage; reason: Reason; target: string };

export function isReason(value: unknown): value is Reason {
  return typeof value === 'string' && reasons.includes(value as Reason);
}

export function isPhase(value: unknown): value is Phase {
  return typeof value === 'string' && phases.includes(value as Phase);
}

function detailsAllowed(phase: string) {
  return phase === 'busy' || phase === 'rejected' || phase === 'recovered' || phase === 'failed';
}

export function reportDetail(phase: string, value?: Detail) {
  if (!detailsAllowed(phase) || !value) return;
  const { stage, reason, target } = value;
  if (stages.includes(stage) && isReason(reason) && typeof target === 'string' && /^[a-f0-9]{64}$/.test(target))
    return { stage, reason, target };
}

export function readDiagnostic(phase: string, value: unknown, heartbeat: number) {
  if (!detailsAllowed(phase) || !value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 5) return;
  const { stage, reason, target, since, attempts } = value as Partial<Detail & { since: number; attempts: number }>;
  if (!stage || !stages.includes(stage) || !isReason(reason) ||
      typeof target !== 'string' || !/^[a-f0-9]{10}$/.test(target) ||
      !since || !Number.isSafeInteger(since) || since < 1 || since > heartbeat ||
      !attempts || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 0x7fffffff) return;
  return { stage, reason, target, since, attempts };
}
