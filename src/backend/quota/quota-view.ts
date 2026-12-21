import type { QuotaView } from '../../contracts/quota.ts';
import type { CachedUsage } from '../../contracts/desktop-usage-cache.ts';
import { readWindows, resetAt } from './quota-model.ts';

export const fallbackMs = 120_000;

export function cacheReading(data: CachedUsage, now: number): Extract<QuotaView, { state: 'ready' }> | undefined {
  const { checkedAt } = data;
  if (!data.member || !data.binding || !Number.isSafeInteger(checkedAt) ||
      checkedAt > now || now - checkedAt >= fallbackMs) return;
  const result = readWindows({ rateLimits: data }, now);
  if (result.state !== 'ready' || result.windows.some(w => w.resetsAt === null)) return;
  return { ...result, checkedAt, fromCache: true };
}

export function quotaSnapshot(view: QuotaView, now: number): QuotaView {
  if (view.state !== 'ready') return view;
  if (resetAt(view.windows) > now) return view;
  const windows = view.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
  return windows.length ? { ...view, windows } : { state: 'expired' };
}
