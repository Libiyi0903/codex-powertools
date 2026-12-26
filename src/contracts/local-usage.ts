// All times in milliseconds. Only LocalView crosses into the desktop renderer.
export type LocalPeriod = 'latest' | 'today' | 'week' | 'month' | '24h' | 'cycle';
export type LocalOrigin = 'desktop' | 'cli' | 'unknown';
export type OriginFilter = 'all' | LocalOrigin;
export type LocalResponse = {
  origin?: LocalOrigin;
  project?: string; // Disambiguated folder label only, never a path.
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
  firstTokenMs?: number;
  // Per-scan thread ordinal and message times are worker-only. Never send
  // thread identifiers to the page, even on failed turns.
  deliveryGroup?: number;
  deliveries?: { tokens: number; durationMs: number; start?: number }[];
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
export type LocalTotals = {
  requests: number; tokens: number; cost: number | null; priced: number;
};
export type LocalBucket = LocalTotals & { start: number; end: number };
export type ModelTotals = LocalTotals & { model: string };
export type ModelStats = ModelTotals & {
  input: number; cache: number; output: number;
  firstTokenMs: number | null; firstTokenSamples: number;
  avgSpeed: number | null; peakSpeed: number | null; speedSamples: number;
};
export type ProjectStats = LocalTotals & {
  project: string | null;
  buckets: (LocalTotals | null)[]; // Same intervals as points. Null means no observations.
  models: ModelTotals[];
};
export type LocalSummary = LocalBucket & {
  missingUsage?: boolean; pendingUsage?: boolean;
  input: number; cache: number; output: number;
  children: number; compactions: number; guardians: number;
  completed: number; failed: number; interrupted: number;
  points: LocalBucket[]; // 32 equal intervals for sparklines.
  heat: LocalBucket[]; // 53 columns of 7 equal time intervals, earliest first.
  models: { model: string; requests: number; tokens: number; buckets: number[] }[]; // Top eight timelines.
  modelStats: ModelStats[]; // All models, including unpriced responses.
  projects: ProjectStats[];
  turnBuckets: { completed: number; failed: number; interrupted: number }[]; // 32 equal intervals.
  errors: Pick<LocalTurn, 'at' | 'status' | 'durationMs' | 'error' | 'model'>[]; // Latest 50 failures only.
};
export type LocalRanges = Partial<Record<LocalPeriod, LocalSummary>>;
export type LocalView = { state: 'idle' | 'loading' | 'identity' | 'unavailable' | 'failed' | 'expired' }
  | Coverage & { state: 'ready'; checkedAt: number; priceDate: string;
    ranges: LocalRanges; byOrigin?: Record<LocalOrigin, LocalRanges> };
