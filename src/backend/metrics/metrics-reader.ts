import { open, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { normalize } from 'node:path';
import { crc32 } from 'node:zlib';
import { MetricAccumulator } from './metrics-model.ts';
import type { MetricsView } from '../../contracts/metrics.ts';
import type { Workspace } from '../../adapters/local-session/thread-index.ts';
import { SessionActivity } from '../session/session-activity.ts';

const batchLimit = 4 * 1024 * 1024;
const lineLimit = 2 * 1024 * 1024;

async function boundary(file: FileHandle, position: number) {
  const bytes = Buffer.allocUnsafe(Math.min(256, position));
  const { bytesRead } = await file.read(bytes, 0, bytes.length, position - bytes.length);
  if (bytesRead !== bytes.length) throw new Error('Session changed');
  return crc32(bytes);
}

// Tail only the already verified rollout. The position always points to a
// complete line boundary (unless draining an oversized record). Partial bytes
// are re-read from disk on append, never cached as conversation content.
export class MetricsReader {
  readonly workspace: Workspace;
  #accumulator: MetricAccumulator;
  #activity: SessionActivity;
  #generation = 0;
  #identity = '';
  #offset = 0;
  #boundary = 0;
  #draining = false;
  #readSize = -1;
  #mtime = 0n;
  #view: MetricsView = 'loading';

  constructor(workspace: Workspace) {
    this.workspace = workspace;
    this.#accumulator = new MetricAccumulator(workspace.threadId);
    this.#activity = new SessionActivity(workspace.cwd);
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

  #reset() {
    this.#generation++;
    this.#activity = new SessionActivity(this.workspace.cwd);
    this.#accumulator = new MetricAccumulator(this.workspace.threadId);
    this.#offset = this.#boundary = 0;
    this.#readSize = -1;
    this.#draining = false;
    this.#view = 'loading';
  }

  #consume(bytes: Buffer) {
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(10, start);
      if (end === -1) break;
      if (this.#offset + start === 0) {
        if (end > lineLimit) throw new Error('Invalid metadata');
        const meta = JSON.parse(bytes.toString('utf8', start, end));
        if (meta?.type !== 'session_meta' || meta.payload?.id !== this.workspace.threadId ||
            normalize(meta.payload.cwd) !== this.workspace.cwd) throw new Error('Session mismatch');
        this.#accumulator.add(meta);
        this.#activity.add(meta);
      } else if (this.#draining || end - start > lineLimit) {
        this.#draining = false;
        this.#accumulator.skipped();
        this.#activity.skipped();
      } else if (end > start) {
        let row;
        try { row = JSON.parse(bytes.toString('utf8', start, end)); }
        catch { this.#accumulator.skipped(); }
        if (row?.type === 'session_meta') {
          if (row.payload?.id !== this.workspace.threadId) throw new Error('Mixed threads');
          this.#activity.skipped();
        } else {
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
      this.#reset();
      this.#identity = identity;
    }
    if (this.#readSize === size) return this.#view;
    const data = Buffer.allocUnsafe(Math.min(size - this.#offset, batchLimit));
    const { bytesRead } = await file.read(data, 0, data.length, this.#offset);
    if (!bytesRead) throw new Error('Short read');
    const complete = this.#offset + bytesRead === size;
    this.#consume(data.subarray(0, bytesRead));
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
    try {
      const path = this.workspace.rollout;
      if (await realpath(path) !== path) throw new Error('Session path changed');
      const file = await open(path, 'r');
      try { return await this.#read(file); }
      finally { await file.close(); }
    } catch {
      this.#reset();
      return 'unavailable';
    }
  }
}
