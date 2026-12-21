import type { QuotaResult, QuotaWindow } from '../../contracts/quota.ts';

type Row = Record<string, unknown>;
export function record(value: unknown): Row | undefined {
  return !!value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

export function codexBucket(result: unknown): Row | undefined {
  const data = record(result);
  if (!data) return;
  // When the keyed response is present but lacks codex, its legacy view can
  // belong to another model. Never borrow a window from another meter.
  const bucket = data.rateLimitsByLimitId == null ? record(data.rateLimits) :
    record(record(data.rateLimitsByLimitId)?.codex);
  if (bucket?.limitId != null && bucket.limitId !== 'codex') return;
  return bucket;
}

export function readWindows(result: unknown, now = Date.now()): QuotaResult {
  const limits = codexBucket(result);
  const windows = new Map<number, QuotaWindow>();
  let expired = false;
  for (const item of [limits?.primary, limits?.secondary]) {
    const candidate = record(item);
    if (!candidate) continue;
    const minutes = candidate.windowDurationMins, used = candidate.usedPercent;
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0 ||
        typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const rawReset = candidate.resetsAt;
    // The wire format is Unix seconds. Treat missing or malformed timestamps
    // as unknown. Do not turn a millisecond value into a far-future reset.
    const resetsAt = typeof rawReset === 'number' && Number.isSafeInteger(rawReset) &&
      rawReset > 0 && rawReset < 100_000_000_000 ? rawReset : null;
    if (resetsAt !== null && resetsAt * 1000 <= now) { expired = true; continue; }
    // Preserve small nonzero balances and consumption until presentation.
    const remaining = 100 - used;
    const prior = windows.get(minutes);
    if (prior && (prior.remaining !== remaining || prior.resetsAt !== resetsAt)) return { state: 'no-limits' };
    windows.set(minutes, { minutes, remaining, resetsAt });
  }
  if (!windows.size) return { state: expired ? 'expired' : 'no-limits' };
  return { state: 'ready', windows: [...windows.values()].sort((a, b) => a.minutes - b.minutes) };
}

export const resetAt = (windows: QuotaWindow[]) =>
  Math.min(...windows.map(w => w.resetsAt === null ? Infinity : w.resetsAt * 1000));
