import type { ExtensionFlags, ExtensionScope, TaskSample } from '../../contracts/enhancements.ts';

export type Source = TaskSample['source'];
export type State = TaskSample['state'];
export type Wait = 'approval' | 'input' | 'child';
export type Reason = 'approval' | 'input' | 'blocked' | 'stalled';
export type Gap = 'offline' | 'stale' | 'conflict' | 'missing' | 'clock';
export type Usage = { tokens: number | null; responses: number | null };
export type Coverage = { status: 'partial' | 'verified' | 'unavailable'; observed?: number;
  windows?: number; panes?: number };

// v1 keys must name a verified (host, thread, turn) in this binding. parent is
// an explicit edge to a parent *turn*. Bare counts must already be globally
// deduplicated, disjoint, Guardian-free turn totals. Omit uncertain fields.
// Optional evidence travels with the same host sample, never from the page.
export type Observation = TaskSample & {
  proof?: {
    binding?: Pick<ExtensionScope, 'scope' | 'generation'>;
    relation?: 'thread-only' | 'uncertain';
    localMirrorOf?: string; // verified Dot -> local execution
    clock?: string;        // common time base required for cross-source unions
    usage?: readonly { id: string; input: number; output: number; guardian?: boolean; snapshot?: boolean }[];
    tools?: readonly { id: string; start: number; end: number }[];
  };
};

export type Options = {
  enabled?: boolean;
  flags?: Pick<ExtensionFlags, 'tasks' | 'waiting' | 'sidebar'>;
  coverage?: Partial<Record<Source, Coverage>>;
  mode?: 'snapshot' | 'delta';
  // Only enable if the host cannot reconstruct these waits and has a
  // verified private partition. Keep outside of TaskView and diagnostics.
  recordWaits?: boolean;
};
export type WaitStat = { category: Wait; count: 1; durationMs: number; ended: number; expires: number };

export type TaskRow = Usage & {
  handle: string;
  target: 'self' | 'parent' | null;
  title: string;
  project: string;
  source: Source;
  mirrored: boolean;
  state: State;
  gap: Gap | null;
  completeSignals: boolean;
  relation: 'verified' | 'thread-only' | 'uncertain';
  observed: number;
  elapsedMs: number | null;
  observedOnly: boolean;
  stateMs: number | null;
  runMs: number | null;
  userMs: number | null;
  childMs: number | null;
  unknownMs: number | null;
  toolsMs: number | null;
  progress: number | null;
  plan: { done: number; total: number } | null;
  reason: Reason | null;
  attention: boolean;
  children: TaskRow[];
  inclusive: Usage & { runMs: number | null };
};

export type TaskView = {
  version: 1;
  status: 'off' | 'identity' | 'ready';
  rows: TaskRow[];
  coverage: Record<Source, Coverage>;
  attentionCount: number;
  sidebarCount: number;
  totals: Usage & { completed: number; failed: number; interrupted: number; excluded: number };
};
