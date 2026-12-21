import type { QuotaStatus } from './quota.ts';

// Unix seconds, like QuotaWindow.resetsAt. Opaque credit IDs, free-form
// titles/descriptions and account metadata must never cross the bridge.
export type ResetSummary = {
  availableCount: number | null;
  ordinaryUsageAllowed: boolean | null;
  details: 'missing' | 'partial' | 'complete';
  credits: { grantedAt: number; expiresAt: number | null }[];
};
export type PersonalResetView = ResetSummary & {
  state: 'idle' | 'loading' | 'ready' | QuotaStatus;
  checkedAt: number | null;
  countChange: number | null;
  recovered: number[];
};

// The closed page retains only this projection. No credit rows or comparisons.
export type PersonalPreview = Pick<PersonalResetView, 'state' | 'checkedAt' | 'availableCount' | 'ordinaryUsageAllowed'> &
  { validUntil: number };
