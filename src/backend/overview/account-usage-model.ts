import { usageCount } from '../../contracts/usage-count.ts';
import type { UsageView } from '../../contracts/account-usage.ts';
import { record } from '../quota/quota-controller.ts';

// Validate the account response shape, but pass only daily buckets to the overview.
export function readUsage(result: Record<string, unknown>): UsageView {
  if (!record(result.summary) || result.threadUsage != null) return { state: 'failed' };
  const dates = new Map<string, number | null>();
  if (Array.isArray(result.dailyUsageBuckets)) {
    for (const item of result.dailyUsageBuckets) {
      const row = record(item);
      const date = row?.startDate;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const at = Date.parse(date);
      if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== date) continue;
      dates.set(date, dates.has(date) ? null : usageCount(row?.tokens));
    }
  }
  const days = [...dates.keys()].sort().map(startDate => ({ startDate, tokens: dates.get(startDate)! }));
  return { state: 'ready', checkedAt: Date.now(), days };
}
