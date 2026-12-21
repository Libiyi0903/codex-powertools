import type { DesktopQuota } from './quota.ts';

export type CachedUsage = DesktopQuota & { member: string; checkedAt: number };
export type CacheWait = 'empty' | 'inactive' | 'ambiguous' | 'mismatch' | 'pending' | 'error' | 'invalidated' | 'window';
