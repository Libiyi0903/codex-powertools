import { open, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { normalize } from 'node:path';
import { crc32 } from 'node:zlib';
import { MetricsEvidence } from './metrics-evidence.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import { MetricAccumulator } from './metrics-model.ts';
import type { MetricsView } from '../../contracts/metrics.ts';
import type { Workspace } from '../../adapters/local-session/thread-index.ts';
import { followsHistory, historyChunks, sameCreator } from '../../adapters/local-session/rollout-history.ts';
import type { RolloutMeta } from '../../adapters/local-session/rollout-history.ts';
import { SessionActivity } from '../session/session-activity.ts';

const batchLimit = 4 * 1024 * 1024;
const lineLimit = 2 * 1024 * 1024;

async function boundary(file: FileHandle, position: number) {
  const bytes = Buffer.allocUnsafe(Math.min(256, position));
  const { bytesRead } = await file.read(bytes, 0, bytes.length, position - bytes.length);
  if (bytesRead !== bytes.length) throw new Error('Session changed');
  return crc32(bytes);
}

// Replay only the retained portions of ancestors, oldest first. Never feed
// these rows into the active file's task state, identity or byte offsets.
async function* replayHistory(workspace: Workspace, stats: MetricAccumulator, evidence?: MetricsEvidence): AsyncGenerator<void, RolloutMeta | undefined> {
  const history = workspace.history ?? [];
  let batch = 0;
  let creator: RolloutMeta | undefined;
  for (const [i, slice] of history.entries()) {
    let first = true, length = 0;
    const pieces: Buffer[] = [];
    for await (const chunk of historyChunks(slice)) {
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start);
        const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
        length += piece.length;
        if (length <= lineLimit) pieces.push(piece);
        if (end === -1) break;
        if (length > lineLimit) {
          if (first) throw new Error('Oversized history header');
          stats.skipped();
          evidence?.skipped();
        } else {
          const row = JSON.parse((pieces.length === 1 ? piece : Buffer.concat(pieces, length)).toString('utf8'));
          evidence?.add(row);
          if (first) {
            if (row?.type !== 'session_meta' || row.payload?.id !== workspace.threadId ||
                !followsHistory(row.payload, history[i - 1])) throw new Error('Invalid history header');
            const { creator_account_id, creator_user_id } = row.payload;
            creator ??= { creator_account_id, creator_user_id };
            if (!sameCreator(creator, row.payload)) throw new Error('History creator changed');
            if (!i) stats.add(row);
            first = false;
          } else {
            if (row?.type === 'session_meta') throw new Error('Mixed history');
            stats.add(row);
          }
        }
        pieces.length = length = 0;
        start = end + 1;
      }
      batch += chunk.length;
      if (batch >= batchLimit) { batch = 0; yield; }
    }
    stats.beginRevision();
    evidence?.revision();
  }
  return creator;
}

// Tail only the already verified rollout. The position always points to a
// complete line boundary (unless draining an oversized record). Partial bytes
// are re-read from disk on append, never cached as conversation content.
export class MetricsReader {
  readonly workspace: Workspace;
  #accumulator: MetricAccumulator;
  #activity: SessionActivity;
  #generation = 0;
  #evidence?: MetricsEvidence;
  #tasksEnabled = false;
  #authorized = false;
  #turnTotals?: { turn: string; totals?: ReturnType<MetricsEvidence['turnUsage']> };
  #identity = '';
  #offset = 0;
  #boundary = 0;
  #draining = false;
  #readSize = -1;
  #mtime = 0n;
  #view: MetricsView = 'loading';
  #replay?: ReturnType<typeof replayHistory>;

  constructor(workspace: Workspace) {
    this.workspace = workspace;
    this.#accumulator = new MetricAccumulator(workspace.threadId);
    this.#activity = new SessionActivity(workspace.cwd);
  }

  // Rebuild task evidence from a verified header on the next read.
  enableTaskEvidence(enabled: boolean) {
    if (enabled === this.#tasksEnabled) return;
    this.#tasksEnabled = enabled;
    this.#authorized = false;
    this.#evidence = undefined;
    this.#identity = '';
  }

  ownerMatches(salt: string, owner: QuotaOwner): boolean {
    this.#authorized = !!this.#identity && typeof this.#view === 'object' &&
      this.#readSize === this.#offset && !this.#draining && !!this.#evidence?.matches(salt, owner);
    return this.#authorized;
  }

  waitPartition(salt: string, owner: QuotaOwner, installKey: Buffer) {
    if (this.ownerMatches(salt, owner)) return this.#evidence?.waitPartition(salt, owner, installKey);
  }

  taskProject() {
    const turn = this.latestTurnId();
    if (turn) return this.#evidence?.taskProject(turn);
  }

  latestTurnId() {
    if (this.#authorized && this.#tasksEnabled) return this.#accumulator.latestTurnId();
  }

  turnUsage(turnId: string) {
    const data = this.turnBreakdown(turnId);
    if (data) return {tokens:data.tokens,responses:data.responses};
  }

  turnBreakdown(turnId: string) {
    if (!turnId || turnId !== this.latestTurnId()) return;
    if (this.#turnTotals?.turn !== turnId) {
      this.#turnTotals = { turn: turnId, totals: this.#evidence?.turnUsage(turnId) };
    }
    return this.#turnTotals.totals;
  }

  activity() {
    const state = this.#activity.snapshot(this.#readSize === this.#offset && !this.#draining);
    return { ...state, generation: this.#generation };
  }

  idleEnd() {
    const turn = this.#activity.idleTurn;
    if (turn && this.#readSize === this.#offset && !this.#draining) return { turn, bytes: this.#offset };
  }

  matchesTurn(id: string) {
    return this.#readSize === this.#offset && !this.#draining && this.#accumulator.matchesTurn(id);
  }

  async isCurrent() {
    const path = this.workspace.rollout;
    try {
      if (path !== await realpath(path)) return false;
      const stats = await stat(path, { bigint: true });
      return this.#offset === this.#readSize && !this.#draining && this.#mtime === stats.mtimeNs &&
        this.#readSize === Number(stats.size) && this.#identity === [stats.dev, stats.ino, stats.birthtimeNs].join('/');
    } catch { return false; }
  }

  async close() {
    const replay = this.#replay;
    this.#replay = undefined;
    this.#identity = '';
    this.#turnTotals = undefined;
    this.#authorized = false;
    this.#evidence = undefined;
    await replay?.return(undefined);
  }

  async #reset() {
    await this.close();
    this.#generation++;
    if (this.#tasksEnabled) this.#evidence = new MetricsEvidence(this.workspace.threadId);
    this.#activity = new SessionActivity(this.workspace.cwd);
    this.#accumulator = new MetricAccumulator(this.workspace.threadId);
    this.#offset = this.#boundary = 0;
    this.#readSize = -1;
    this.#draining = false;
    this.#view = 'loading';
  }

  #consume(bytes: Buffer, creator?: RolloutMeta) {
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(10, start);
      if (end === -1) break;
      if (this.#offset + start === 0) {
        if (end > lineLimit) throw new Error('Invalid metadata');
        const meta = JSON.parse(bytes.toString('utf8', start, end));
        if (meta?.type !== 'session_meta' || meta.payload?.id !== this.workspace.threadId ||
            normalize(meta.payload.cwd) !== this.workspace.cwd) throw new Error('Session mismatch');
        if (creator && !sameCreator(creator, meta.payload)) throw new Error('Session creator changed');
        if (!this.workspace.historyIncomplete && !followsHistory(meta.payload, this.workspace.history?.at(-1))) {
          throw new Error('History link changed');
        }
        this.#accumulator.add(meta);
        this.#evidence?.add(meta);
        this.#activity.add(meta);
      } else if (this.#draining || end - start > lineLimit) {
        this.#draining = false;
        this.#accumulator.skipped();
        this.#evidence?.skipped();
        this.#activity.skipped();
      } else if (end > start) {
        let row;
        try { row = JSON.parse(bytes.toString('utf8', start, end)); }
        catch { this.#accumulator.skipped(); }
        if (row?.type === 'session_meta') {
          this.#evidence?.deny();
          if (row.payload?.id !== this.workspace.threadId) throw new Error('Mixed threads');
          this.#activity.skipped();
        } else {
          this.#evidence?.add(row);
          this.#activity.add(row);
          try { this.#accumulator.add(row); }
          catch { this.#accumulator.skipped(); }
        }
      }
      start = end + 1;
    }
    if (this.#draining || bytes.length - start > lineLimit) {
      if (this.#offset + start === 0) throw new Error('Invalid metadata');
      this.#draining = true;
      this.#evidence?.skipped();
      this.#accumulator.skipped();
      this.#activity.skipped();
      start = bytes.length;
    }
    this.#offset += start;
  }

  async #read(file: FileHandle): Promise<MetricsView> {
    const stats = await file.stat({ bigint: true });
    const size = Number(stats.size), mtime = stats.mtimeNs;
    if (!stats.isFile() || !size || !Number.isSafeInteger(size)) throw new Error('Invalid file');
    const identity = [stats.dev, stats.ino, stats.birthtimeNs].join('/');
    if (identity !== this.#identity || size < this.#readSize ||
        (size === this.#readSize && this.#mtime !== mtime) ||
        (this.#offset && this.#boundary !== await boundary(file, this.#offset))) {
      await this.#reset();
      this.#identity = identity;
      if (this.workspace.historyIncomplete) this.#accumulator.skipped();
      else if (this.workspace.history?.length) this.#replay = replayHistory(this.workspace, this.#accumulator, this.#evidence);
    }
    let creator: RolloutMeta | undefined;
    if (this.#replay) {
      try {
        const result = await this.#replay.next();
        if (!result.done) return 'loading';
        creator = result.value;
      } catch {
        // A bad link invalidates the whole prefix, never the active file.
        this.#accumulator = new MetricAccumulator(this.workspace.threadId);
        if (this.#evidence) this.#evidence = new MetricsEvidence(this.workspace.threadId);
        this.#accumulator.skipped();
      }
      this.#replay = undefined;
    }
    if (this.#readSize === size) return this.#view;
    const data = Buffer.allocUnsafe(Math.min(size - this.#offset, batchLimit));
    const { bytesRead } = await file.read(data, 0, data.length, this.#offset);
    if (!bytesRead) throw new Error('Short read');
    const complete = this.#offset + bytesRead === size;
    this.#turnTotals = undefined;
    this.#consume(data.subarray(0, bytesRead), creator);
    if (!this.#offset) throw new Error('Incomplete metadata');
    this.#boundary = await boundary(file, this.#offset);
    this.#readSize = complete ? size : -1;
    this.#mtime = mtime;
    this.#view = complete ? this.#accumulator.snapshot() : 'loading';
    return this.#view;
  }

  // Catch up without waiting for a desktop poll between 4 MiB batches.
  // Bound work even if the file keeps growing or the clock stalls.
  async readBurst(current: () => boolean): Promise<MetricsView> {
    if (!current()) return 'loading';
    const deadline = performance.now() + 45;
    for (let batch = 0; batch < 12; batch++) {
      const before = this.#offset;
      const view = await this.read();
      if (!current()) return 'loading';
      if (view !== 'loading' || this.#offset <= before || performance.now() >= deadline) return view;
    }
    return 'loading';
  }

  async read(): Promise<MetricsView> {
    this.#authorized = false;
    try {
      const path = this.workspace.rollout;
      if (await realpath(path) !== path) throw new Error('Session path changed');
      const file = await open(path, 'r');
      try { return await this.#read(file); }
      finally { await file.close(); }
    } catch {
      await this.#reset();
      return 'unavailable';
    }
  }
}
