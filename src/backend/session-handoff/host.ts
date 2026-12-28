import type { ExportTurn } from '../../contracts/enhancements.ts';
import type { ProjectFacts } from './content.ts';

// These handles are private to the trusted adapter. None are rendered or returned in a view.
// scope covers the verified workspace + member. generation changes on any binding change.
export type Source = {
  version: 1; scope: string; generation: number;
  window: string; pane: string; project: string; thread: string;
};
export type Route = Pick<Source, 'scope' | 'generation' | 'window' | 'pane' | 'project'> & {
  route: string; workspaceLabel: string; projectLabel: string;
};
export type Target = Route & { draft: string; thread?: string };
export type Request = { source: Source; operation: string; revision: number; signal: AbortSignal };
export type Receipt = Pick<Request, 'source' | 'operation' | 'revision'>;
export type Reply<T> = Promise<Receipt & T>;
export type Fields = { typing: boolean; queued: number; attachments: number };
export type InputState = Fields & { hasDraft: boolean; lastTurn: string; state: 'busy' | 'idle' | 'unknown' };
export type DraftState = Fields & { target: Target; stamp: string; idle: boolean; exact: boolean };
export type Stage = 'generate' | 'create' | 'fill' | 'send';
export type Capability = 'history' | 'generate' | 'wait' | 'prefill' | 'send';

// All calls must revalidate the immutable binding at use time. Mutations are conditional
// on the supplied source turn or draft stamp. Abort cancels pending work, never native tasks.
// claim is atomic across panes and remounts. Do not expire a pending/unknown claim on detach.
// Only a certified negative receipt can release a claim for another attempt.
export type HandoffHost = {
  capabilities: Partial<Record<Capability, true>>;
  current(): Source | null;
  onInvalidate(stop: () => void): () => void;
  claim?(request: Request, stage: Stage): boolean;
  settle?(request: Request, stage: Stage, result: 'done' | 'none' | 'unknown'): void;

  // Index contains no text. One newest-first snapshot of the current branch, visible turns only.
  list?(request: Request, cursor: string | null): Reply<{
    snapshot: string; total: number; entries: { key: string; position: number }[]; next: string | null;
  }>;
  // An exact snapshot read. Exclude withdrawn messages, commentary, tools, reasoning and binary data.
  read?(request: Request, snapshot: string, keys: string[]): Reply<{
    snapshot: string; visibleFinalOnly: true; complete: true; turns: ExportTurn[];
  }>;
  facts?(request: Request): Reply<{ facts: ProjectFacts }>;
  input?(request: Request): Reply<InputState>;
  wait?(request: Request, turn: string): Reply<{ turn: string; outcome: 'completed' | 'failed' | 'interrupted' }>;
  generate?(request: Request, lastTurn: string, instruction: string): Reply<
    { state: 'accepted'; turn: string } | { state: 'failed' | 'unknown' }
  >;
  final?(request: Request, turn: string): Reply<{ turn: string } & (
    { state: 'completed'; final: string; complete: true } | { state: 'failed' | 'unknown' | 'unreadable' }
  )>;

  // Resolve without creating. Recheck the exact intended destination after user confirmation.
  destination?(request: Request): Reply<{ route: Route }>;
  create?(request: Request, route: Route): Reply<
    { state: 'created'; target: Target } | { state: 'none' | 'unknown' }
  >;
  // Compare in the target pane. Never transmit its existing draft, even on mismatch.
  inspect?(request: Request, target: Target, expected: string): Reply<DraftState>;
  fill?(request: Request, target: Target, stamp: string, text: string): Reply<{
    target: Target; state: 'written' | 'none' | 'unknown';
  }>;
  // Prove the accepted send, the newly assigned thread and turn/started belong to this exact
  // reserved draft. A transport timeout or ambiguous response must reject or return unknown.
  send?(request: Request, target: Target, stamp: string, expected: string): Reply<{ target: Target } & (
    { state: 'started'; thread: string; turn: string; matched: true } | { state: 'none' | 'unknown' }
  )>;
};

export type History = { snapshot: string; keys: string[] };

export async function listVisibleTurns(page: (cursor: string | null) => Promise<{
  snapshot: string; total: number; entries: { key: string; position: number }[]; next: string | null;
}>): Promise<History> {
  const cursors = new Set<string>();
  const positions = new Map<string, number>();
  let snapshot: string | undefined, total: number | undefined, cursor: string | null = null;
  do {
    const data = await page(cursor);
    snapshot ??= data.snapshot;
    total ??= data.total;
    if (!snapshot || typeof snapshot !== 'string' || data.snapshot !== snapshot || data.total !== total ||
        !Number.isSafeInteger(total) || total < 0) throw Error('snapshot changed');
    const count = positions.size;
    for (const { key, position } of data.entries) {
      if (typeof key !== 'string' || !key || !Number.isSafeInteger(position) || position <= 0) throw Error('bad index');
      if (positions.get(key) === position) continue;
      if (positions.has(key) || position !== total - positions.size) throw Error('branch changed');
      positions.set(key, position);
    }
    cursor = data.next;
    if (cursor !== null) {
      if (!cursor || typeof cursor !== 'string' || cursors.has(cursor) || positions.size === count) throw Error('bad cursor');
      cursors.add(cursor);
    }
  } while (cursor !== null);
  if (total !== positions.size) throw Error('incomplete history');
  return { snapshot, keys: Array.from(positions.keys()).reverse() };
}
