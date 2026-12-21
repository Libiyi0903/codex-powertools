import type { QuotaStatus, QuotaWindow } from './quota.ts';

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
export function validUntil(view: PersonalResetView) {
  return Math.min((view.checkedAt ?? 0) + 15 * 60_000,
    ...view.credits.map(c => c.expiresAt === null ? Infinity : c.expiresAt * 1000));
}
export function preview(view: PersonalResetView): PersonalPreview {
  const { state, checkedAt, availableCount, ordinaryUsageAllowed } = view;
  return { state, checkedAt, availableCount, ordinaryUsageAllowed, validUntil: validUntil(view) };
}

function empty(): ResetSummary {
  return { availableCount: null, ordinaryUsageAllowed: null, details: 'missing', credits: [] };
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 100_000_000_000;
}

export function readResetSummary(result: Record<string, unknown>, now = Date.now()): ResetSummary {
  const summary = empty();
  if (typeof result.ordinaryUsageAllowed === 'boolean') summary.ordinaryUsageAllowed = result.ordinaryUsageAllowed;
  const raw = result.rateLimitResetCredits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return summary;
  const { availableCount, credits } = raw as Record<string, unknown>;
  if (typeof availableCount !== 'number' || !Number.isSafeInteger(availableCount) || availableCount < 0) return summary;
  summary.availableCount = availableCount;
  if (!Array.isArray(credits) || credits.length > availableCount) return summary;
  const seen = new Set<string>();
  // The server can cap this list. Do not infer a total or the earliest
  // expiry from a partial list, even when it contains no rows.
  for (const row of credits.slice(0, 100)) {
    if (!row || row.status !== 'available' || row.resetType !== 'codexRateLimits' ||
        typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id) ||
        !timestamp(row.grantedAt) || row.grantedAt * 1000 > now ||
        (row.expiresAt !== null && (!timestamp(row.expiresAt) || row.expiresAt * 1000 <= now))) continue;
    seen.add(row.id);
    summary.credits.push({ grantedAt: row.grantedAt, expiresAt: row.expiresAt });
  }
  summary.credits.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  summary.details = summary.credits.length === availableCount ? 'complete' : 'partial';
  return summary;
}

export function personalState(state: PersonalResetView['state'], checkedAt: number | null = null): PersonalResetView {
  return { ...empty(), state, checkedAt, countChange: null, recovered: [] };
}

// Call only with same-account readings from the same Codex meter. Ordinary
// window expiry is not evidence of an early recovery. No activity attribution.
export function personalReading(summary: ResetSummary, now: number, windows: QuotaWindow[],
    previous?: { count: number | null; windows: QuotaWindow[] }): PersonalResetView {
  const count = previous?.count;
  const recovered = windows.filter(w => previous?.windows.some(old => old.minutes === w.minutes &&
    old.resetsAt !== null && old.resetsAt * 1000 > now && w.remaining > old.remaining)).map(w => w.minutes);
  return {
    ...summary, state: 'ready', checkedAt: now, recovered,
    countChange: count == null || summary.availableCount === null ? null : summary.availableCount - count,
  };
}
