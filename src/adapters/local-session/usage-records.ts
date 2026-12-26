import { isUsageCount } from '../../contracts/usage-count.ts';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { LocalOrigin, LocalResponse } from '../../contracts/local-usage.ts';

export type Creator = { account: string; user: string };
export type ProjectRef = { key: string; name: string };
type RecordLocation = { id: string; at: number; endByte: number };
export type UsageRow = Omit<LocalResponse, 'guardian' | 'compaction'> & RecordLocation & { turn: string };
type Terminal = { at: number; endByte: number; status: 'completed' | 'failed' | 'interrupted' };
export type Delivery = { id: string; start: number; durationMs: number; tokens: number };
type Timing = { turn: string; at: number } & ({ firstTokenMs: number } | Delivery);
type FileRows = {
  started: Set<string>;
  origins: Map<string, LocalOrigin>;
  projects: Map<string, ProjectRef | null>;
  ended: Map<string, Terminal | null>;
  timings: Timing[];
  invalidUsage: (RecordLocation & { turn?: string })[];
  rows: UsageRow[]; guardians: Set<string>; compactions: Set<string>; partial: boolean; bytes: number;
};
type Parsed = FileRows & { stamp: string; thread: string; account: string; user: string };

const lineLimit = 16 * 1024 * 1024;
const chunkSize = 256 * 1024;
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 192 && !/\s/.test(value);
}
function object(x: unknown) {
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
}

// These are model identifiers, never an agent name, command or configuration dump.
function modelName(x: unknown) {
  return typeof x === 'string' && /^(?:gpt-|o[1-9]|codex-)[a-z0-9.-]{0,60}$/i.test(x) ? x : null;
}

// Never open recorded directories. Only the known Codex conversation layout
// can contribute a calendar date, never arbitrary parent names or path text.
export function projectRef(value: unknown, creator: Creator): ProjectRef | null {
  if (typeof value !== 'string' || value.length > 32767 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const raw = value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  const windows = /^[a-z]:[\\/][^:"*?<>|]*$/i.test(raw);
  if (!windows && !/^\/(?!\/)/.test(raw)) return null;
  const path = windows ? win32 : posix;
  const directory = path.normalize(raw).replace(/[\\/]$/, '');
  const name = path.basename(directory).trim();
  if (!/^[\p{L}\p{M}\p{N}_.+()（）# -]{1,96}$/u.test(name) ||
      /^(?:[a-z]:\\Users|\/(?:home|Users))[\\/][^\\/]+$/i.test(directory) ||
      [creator.account, creator.user].some(id => name.toLowerCase().includes(id.toLowerCase()))) return null;
  const key = createHash('sha256').update(windows ? directory.toLowerCase() : directory).digest('hex');
  const day = windows && /^[a-z]:\\Users\\[^\\]+\\Documents\\Codex\\(\d{4}-\d{2}-\d{2})$/i.exec(path.dirname(directory))?.[1];
  if (day && new Date(day).toJSON()?.slice(0, 10) === day) {
    return { key, name: name + ' · ' + day.replaceAll('-', '/') };
  }
  return { key, name };
}

export function combineProject(previous: ProjectRef | null | undefined, next: ProjectRef | null) {
  if (previous === undefined) return next;
  return previous?.key === next?.key ? previous : null;
}

// Never inherit session_meta.source: the desktop and CLI can resume the same
// thread. Only keep explicit per-event evidence. Opaque IDs, paths, versions
// and unknown future clients are not provenance.
export function combineOrigin(a?: LocalOrigin, b?: LocalOrigin): LocalOrigin | undefined {
  if (!a || !b) return a ?? b;
  return a === b ? a : 'unknown';
}

function eventOrigin(p: Record<string, unknown>) {
  let origin: LocalOrigin | undefined;
  for (const value of [p.originator, p.source, p.session_source]) {
    if (value == null) continue;
    const name = typeof value === 'string' ? value.toLowerCase() : '';
    const tag = name === 'cli' || name === 'codex_cli_rs' ? 'cli' :
      name === 'desktop' || name === 'codex_desktop' ? 'desktop' : undefined;
    origin = combineOrigin(origin, tag);
  }
  return origin;
}

// The current-thread and historical readers accept the same response fields.
export function usageRecord(p: Record<string, unknown>, thread: string, at: number, endByte: number, child: boolean): UsageRow | undefined {
  const u = object(p.usage);
  if (p.thread_id !== thread || !id(p.response_id) || !Number.isFinite(at) || !id(p.turn_id) || !u ||
      !isUsageCount(u.input_tokens) || !isUsageCount(u.output_tokens) || !isUsageCount(u.cached_input_tokens) ||
      u.cached_input_tokens > u.input_tokens || !Number.isSafeInteger(u.input_tokens + u.output_tokens) ||
      (u.total_tokens != null && u.total_tokens !== u.input_tokens + u.output_tokens)) return;
  return { id: p.response_id, turn: p.turn_id, at, endByte, model: modelName(p.model), child, origin: eventOrigin(p),
    input: u.input_tokens, cache: u.cached_input_tokens, output: u.output_tokens,
    writes: isUsageCount(u.cache_write_input_tokens) ? u.cache_write_input_tokens : null };
}

function parser(thread: string, creator: Creator) {
  const data: FileRows = { rows: [], invalidUsage: [], started: new Set(), origins: new Map(), ended: new Map(), guardians: new Set(),
    projects: new Map(), timings: [], compactions: new Set(), partial: false, bytes: 0 };
  let first = true, child = false;
  function line(bytes: Buffer, endByte: number) {
    // Avoid materializing messages, commands and embedded images in the common wire format.
    if (!first) {
      const prefix = bytes.toString('utf8', 0, 220);
      const type = /"type"\s*:\s*"([^"]+)"/.exec(prefix)?.[1];
      if (type && !['token_usage_record', 'turn_context', 'event_msg', 'compacted', 'session_meta'].includes(type)) return;
      if (type === 'event_msg') {
        const event = /"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(prefix)?.[1];
        if (event === 'item_completed') {
          // Skip large tool results before parsing. Only AgentMessage carries reply timing.
          const kind = /"item"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(bytes.toString('utf8', 0, 512))?.[1];
          if (kind && kind !== 'AgentMessage') return;
        } else if (event && !['raw_response_completed', 'task_started', 'turn_started', 'task_complete', 'turn_aborted'].includes(event)) return;
      }
    }
    let row;
    try { row = object(JSON.parse(bytes.toString('utf8'))); }
    catch {
      if (first) throw new Error('Invalid header');
      data.partial = true;
      return;
    }
    const p = object(row?.payload);
    if (first) {
      if (row?.type !== 'session_meta' || p?.id !== thread ||
          p.creator_user_id !== creator.user || p.creator_account_id !== creator.account) {
        throw new Error('Unverified creator');
      }
      if (p.account_scoped !== true) throw new UnscopedFile();
      first = false;
      child = !!p.parent_thread_id || !!object(p.source)?.subagent;
      return;
    }
    if (row?.type === 'session_meta') throw new Error('Mixed session headers');
    if (!p) return;
    // A resumed thread may change working directories. Never reuse the
    // session header or a neighbouring turn to fill a missing context.
    if (row?.type === 'turn_context') {
      if (id(p.turn_id) && (p.thread_id == null || p.thread_id === thread) && p.cwd != null) {
        data.projects.set(p.turn_id, combineProject(data.projects.get(p.turn_id), projectRef(p.cwd, creator)));
      }
      return;
    }
    if (row?.type === 'compacted') {
      if (id(p.compaction_response_id)) data.compactions.add(p.compaction_response_id);
      return; // latest_token_usage_record repeats an earlier row.
    }
    if (row?.type === 'event_msg' && p.type === 'raw_response_completed' && object(p.guardian) && id(p.response_id)) {
      data.guardians.add(p.response_id);
      return;
    }
    if (row?.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started') && id(p.turn_id)) {
      data.started.add(p.turn_id);
      const origin = combineOrigin(data.origins.get(p.turn_id), eventOrigin(p));
      if (origin) data.origins.set(p.turn_id, origin);
      return;
    }
    const at = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    if (row?.type === 'event_msg' && p.type === 'item_completed') {
      const item = object(p.item), start = p.started_at_ms, end = p.completed_at_ms, tokens = p.content_token_count;
      if (p.thread_id === thread && id(p.turn_id) && item?.type === 'AgentMessage' && id(item.id) &&
          Number.isFinite(at) && isUsageCount(start) && isUsageCount(end) && end > start && isUsageCount(tokens) && tokens > 0) {
        data.timings.push({ turn: p.turn_id, at, id: item.id, start, durationMs: end - start, tokens });
      }
      return;
    }
    if (row?.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
      if (!id(p.turn_id) || !Number.isFinite(at)) { data.partial = true; return; }
      const status = p.type === 'turn_aborted' ? 'interrupted' : p.error == null ? 'completed' : 'failed';
      const latency = p.time_to_first_token_ms;
      if (status === 'completed' && (p.thread_id == null || p.thread_id === thread) && isUsageCount(latency) &&
          (p.duration_ms == null || (isUsageCount(p.duration_ms) && latency <= p.duration_ms))) {
        data.timings.push({ turn: p.turn_id, at, firstTokenMs: latency });
      }
      const previous = data.ended.get(p.turn_id);
      if (previous === undefined) data.ended.set(p.turn_id, { status, at, endByte });
      else if (previous?.status !== status || previous.at !== at) data.ended.set(p.turn_id, null);
      return;
    }
    if (row?.type !== 'token_usage_record') return;
    const record = usageRecord(p, thread, at, endByte, child);
    if (!record) {
      if (p.thread_id !== thread || !id(p.response_id) || !Number.isFinite(at)) data.partial = true;
      else data.invalidUsage.push({ id: p.response_id, at, endByte, turn: id(p.turn_id) ? p.turn_id : undefined });
      return;
    }
    data.rows.push(record);
  }
  let pieces: Buffer[] = [], length = 0;
  function consume(chunk: Buffer) {
    data.bytes += chunk.length;
    for (let pos = 0; pos < chunk.length;) {
      const end = chunk.indexOf(10, pos);
      const bytes = chunk.subarray(pos, end === -1 ? chunk.length : end);
      length += bytes.length;
      if (length > lineLimit) {
        if (first) throw new Error('Oversized metadata');
        data.partial = true;
      } else if (end === -1) pieces.push(Buffer.from(bytes));
      else if (length) line(pieces.length ? Buffer.concat([...pieces, bytes], length) : bytes,
        data.bytes - chunk.length + end + 1);
      if (end === -1) break;
      pos = end + 1;
      length = 0;
      pieces = [];
    }
  }
  return { consume, finish() {
    if (first) throw new Error('Missing metadata');
    data.partial ||= length !== 0;
    return data;
  } };
}

export class UnscopedFile extends Error {}

// An unchanged file contributes its own rows exactly once. Replace the entire
// contribution on append, rewrite, inode change or truncation. No on-disk cache.
export class RolloutCache {
  readonly #files = new Map<string, Parsed>();
  readonly #buffer = Buffer.allocUnsafe(chunkSize);

  retain(keep: Set<string>) {
    for (const key of this.#files.keys()) if (!keep.has(key)) this.#files.delete(key);
  }

  async read(path: string, thread: string, creator: Creator): Promise<FileRows> {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile() || !stat.size || !Number.isSafeInteger(Number(stat.size))) throw new Error('Invalid file');
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    const cached = this.#files.get(path);
    if (cached?.stamp === stamp && cached.thread === thread && cached.user === creator.user &&
        cached.account === creator.account) return cached;
    this.#files.delete(path);
    if (realpathSync.native(path) !== path) throw new Error('Unexpected rollout path');
    const fd = openSync(path, 'r');
    try {
      const before = fstatSync(fd, { bigint: true });
      if (before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size) throw new Error('File replaced');
      const reader = parser(thread, creator);
      const size = Number(stat.size);
      function* chunks(buffer?: Buffer) {
        for (let pos = 0; pos < size;) {
          // zstd can retain the chunk asynchronously. Only synchronous parsing
          // can share a reusable read buffer.
          const bytes = buffer ?? Buffer.allocUnsafe(chunkSize);
          const n = readSync(fd, bytes, 0, Math.min(chunkSize, size - pos), pos);
          if (!n) throw new Error('Rollout truncated');
          yield bytes.subarray(0, n);
          pos += n;
        }
      }
      if (path.endsWith('.zst')) {
        await pipeline(chunks(), createZstdDecompress({ chunkSize }), async stream => {
          for await (const bytes of stream) reader.consume(bytes);
        });
      } else {
        for (const chunk of chunks(this.#buffer)) reader.consume(chunk);
      }
      const result = reader.finish();
      const after = fstatSync(fd, { bigint: true });
      if (after.size < stat.size || (after.size === stat.size && after.mtimeNs !== stat.mtimeNs)) {
        throw new Error('Rollout changed');
      }
      if (after.size === stat.size) this.#files.set(path, { ...result, stamp, thread, ...creator });
      else result.partial = true;
      return result;
    } finally { closeSync(fd); }
  }
}
