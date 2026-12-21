import type { QuotaOwner, QuotaStatus } from './quota.ts';

export type UsageView = {
  state: 'ready'; checkedAt: number; days: { startDate: string; tokens: number | null }[];
} | { state: 'idle' | 'loading' | QuotaStatus };
export type UsageReader = (owner: QuotaOwner, signal: AbortSignal) => Promise<UsageView>;
