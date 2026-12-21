// Public quota data contains only window measurements and state, never
// identifiers, credits, plan details or historical session rate_limits.
export type QuotaWindow = { minutes: number; remaining: number; resetsAt: number | null; rounded?: boolean };
export type QuotaStatus = 'signed-out' | 'unsupported' | 'identity' | 'no-limits' | 'expired' |
  'unavailable' | 'network' | 'timeout' | 'failed';
export type QuotaResult = { state: 'ready'; windows: QuotaWindow[] } | { state: QuotaStatus };
export type QuotaView = { state: 'ready'; windows: QuotaWindow[]; checkedAt: number; refreshing?: boolean;
  mirrored?: boolean; nativeOnly?: boolean; fromCache?: boolean } |
  { state: 'loading' | QuotaStatus };
// These comparison keys stay on the local bridge. Limits can identify a
// workspace without identifying the person who is signed into it.
export type QuotaOwner = { binding: string; member?: string };
export type DesktopQuota = QuotaOwner & { primary?: unknown; secondary?: unknown; pairedAt?: number };
