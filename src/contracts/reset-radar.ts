// All timestamps crossing the bridge are Unix milliseconds. Only the public
// source adapter creates these events, never the account or thread readers.
export type ResetEvent = {
  id: string; at: number; kind: 'regular' | 'banked' | 'unknown';
  observed: boolean; text: string; url: string | null; source: 'primary' | 'backup';
};
export type RadarView = {
  revision: number;
  loading: boolean; stale: boolean;
  // A failed check can leave a valid snapshot on screen without confirming a new execution.
  syncFailed?: boolean;
  source: ResetEvent['source'] | null; updatedAt: number | null;
  expiresAt?: number;
  cacheFailed?: boolean;
  scheduled: (ResetEvent & { deadline: number | null; conflict: boolean }) | null;
  announcement?: ResetEvent;
  watch: { text: string; url: string | null; expiresAt: number; chance: number | null } | null;
  history: ResetEvent[]; complete: boolean;
  stats: { count: number; averageMs: number | null; longestMs: number | null };
  error: string | null;
};
