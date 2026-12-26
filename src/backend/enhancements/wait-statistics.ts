import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { atomic, folder, locked } from '../maintenance/state.ts';

type WaitEvent = { category: 'approval' | 'input' | 'child'; durationMs: number; ended: number };
export const retention = 30 * 24 * 60 * 60_000;

function retained(items: unknown, now: number) {
  const result: WaitEvent[] = [];
  if (!Array.isArray(items)) return result;
  for (const item of items) {
    if (!item || !['approval', 'input', 'child'].includes(item.category) ||
        !Number.isSafeInteger(item.ended) || item.ended > now || item.ended <= now - retention ||
        !Number.isSafeInteger(item.durationMs) || item.durationMs < 0) continue;
    result.push({ category: item.category, durationMs: item.durationMs, ended: item.ended });
  }
  return result;
}

// A verified reader derives the partition locally. No worker-local bindings or
// account, task or project identifiers form part of the saved event.
export class WaitStatistics {
  readonly #root: string;
  readonly #dir: string;
  #key?: Buffer;
  #next = 0;
  #queue = Promise.resolve();
  constructor(root: string) {
    this.#root = root;
    this.#dir = join(folder(root), 'wait-statistics');
  }
  key() {
    if (this.#key) return this.#key;
    try {
      mkdirSync(this.#dir, { recursive: true });
      if (!lstatSync(this.#dir).isDirectory()) return;
      const file = join(this.#dir, 'installation.key');
      if (!existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
      if (!lstatSync(file).isFile()) return;
      const key = readFileSync(file);
      if (key.length === 32) return this.#key = key;
    } catch { /* An unavailable partition never falls back to a shared file. */ }
  }
  #file(partition: string) {
    if (!/^[a-f0-9]{64}$/.test(partition)) throw new Error('Invalid statistics partition');
    return join(this.#dir, partition + '.json');
  }
  #read(path: string) {
    if (!existsSync(path)) return [];
    if (!lstatSync(this.#dir).isDirectory() || !lstatSync(path).isFile()) throw new Error('Invalid statistics file');
    const rows = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('Invalid statistics data');
    return rows;
  }
  summary(partition: string, now = Date.now()) {
    const events = retained(this.#read(this.#file(partition)), now);
    return { count: events.length, durationMs: events.reduce((n, item) => n + item.durationMs, 0),
      expires: events.reduce((at, item) => Math.min(at,item.ended + retention),now+60_000) };
  }
  append(partition: string, items: readonly WaitEvent[], now = Date.now()) {
    const rows = retained(items, now);
    if (!rows.length) return this.#queue;
    const file = this.#file(partition);
    return this.#serialize(async () => {
      const data = retained(this.#read(file), now);
      await atomic(file, JSON.stringify(data.concat(rows)));
    });
  }
  prune(now = Date.now()) {
    if (now < this.#next || !existsSync(this.#dir)) return this.#queue;
    this.#next = now + 3_600_000;
    return this.#serialize(async () => {
      if (!lstatSync(this.#dir).isDirectory()) return;
      for (const name of readdirSync(this.#dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = join(this.#dir, name);
        try {
          const data = this.#read(path), rows = retained(data, now);
          if (!rows.length) await unlink(path);
          else if (rows.length !== data.length) await atomic(path, JSON.stringify(rows));
        } catch { /* One malformed file must not prevent the other partitions expiring. */ }
      }
    });
  }
  #serialize(work: () => Promise<void>) {
    const pending = this.#queue.then(() => locked(this.#root, work));
    this.#queue = pending.catch(() => {});
    return pending;
  }
}
