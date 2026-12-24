// All times in milliseconds. Only LocalView crosses into the desktop renderer.
export type LocalPeriod = 'latest' | 'today' | 'week' | 'month' | '24h' | 'cycle';
export type LocalOrigin = 'desktop' | 'cli' | 'unknown';
export type OriginFilter = 'all' | LocalOrigin;
export type LocalResponse = {
  origin?: LocalOrigin;
  at: number;
  model: string | null;
  input: number; // Includes cache reads and writes.
  cache: number;
  writes: number | null;
  output: number;
  child: boolean;
  compaction: boolean;
  guardian: boolean;
};
export type LocalTurn = {
  origin?: LocalOrigin;
  at: number;
  status: 'completed' | 'interrupted' | 'failed';
  durationMs: number | null;
  error: string | null; // Allowlisted category only.
  model: string | null; // Unique model in the turn's own usage, otherwise unknown.
};
// Untimed uncertainty can suppress a misleading zero. It never proves a usage gap.
type Coverage = { partial: boolean; unscoped?: boolean; projectionLag?: boolean; noFiles?: boolean };
export type LocalDataset = Coverage & {
  responses: LocalResponse[]; turns: LocalTurn[];
  missingUsageAt?: number[]; pendingUsageAt?: number[]; // Worker only, before range selection.
};
export type LocalBucket = {
  start: number; end: number; requests: number; tokens: number; cost: number | null; priced: number;
};
export type LocalSummary = LocalBucket & {
  missingUsage?: boolean; pendingUsage?: boolean;
  input: number; cache: number; output: number;
  children: number; compactions: number; guardians: number;
  completed: number; failed: number; interrupted: number;
  points: LocalBucket[]; // 32 equal intervals for sparklines.
  heat: LocalBucket[]; // 53 columns of 7 equal time intervals, earliest first.
  models: { model: string; requests: number; tokens: number; buckets: number[] }[]; // 32 counts per model.
  turnBuckets: { completed: number; failed: number; interrupted: number }[]; // 32 equal intervals.
  errors: LocalTurn[]; // Latest 50 failures only.
};
export type LocalRanges = Partial<Record<LocalPeriod, LocalSummary>>;
export type LocalView = { state: 'idle' | 'loading' | 'identity' | 'unavailable' | 'failed' | 'expired' }
  | Coverage & { state: 'ready'; checkedAt: number; priceDate: string;
    ranges: LocalRanges; byOrigin?: Record<LocalOrigin, LocalRanges> };
