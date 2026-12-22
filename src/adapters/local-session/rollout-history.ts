import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createZstdDecompress } from 'node:zlib';

export type HistorySlice = { rollout: string; version: string; bytes: number; lines: number; stamp: string };
export type RolloutMeta = {
  id?: string; cwd?: unknown; history_base?: unknown; creator_user_id?: unknown; creator_account_id?: unknown;
};
export const threadPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function link(value: unknown) {
  const base = value as { thread_id?: unknown; end_byte_offset?: unknown; end_ordinal_exclusive?: unknown } | null;
  const version = base?.thread_id, bytes = base?.end_byte_offset, lines = base?.end_ordinal_exclusive;
  if (typeof version !== 'string' || !threadPattern.test(version) ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      typeof lines !== 'number' || !Number.isSafeInteger(lines) || lines <= 0 || lines > bytes) return;
  return { version, bytes, lines };
}

export function followsHistory(meta: RolloutMeta, previous?: HistorySlice) {
  if (!previous) return meta.history_base == null;
  const base = link(meta.history_base);
  return base?.version === previous.version && base.bytes === previous.bytes && base.lines === previous.lines;
}

export function sameCreator(a: RolloutMeta, b: RolloutMeta) {
  return a.creator_account_id === b.creator_account_id && a.creator_user_id === b.creator_user_id;
}

// The index stores the active path only. An ancestor is identified by its
// version UUID and must still belong to this exact logical conversation.
async function locate(root: string, thread: string, version: string) {
  const date = new Date(parseInt(version.replaceAll('-', '').slice(0, 12), 16));
  const days = new Set([date.toISOString().slice(0, 10), date.toLocaleDateString('sv-SE')]);
  const suffix = thread + (version === thread ? '' : '_' + version);
  let found: string | undefined;
  for (const day of days) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
    const dir = join(root, ...day.split('-'));
    try {
      if (await realpath(dir) !== dir) throw new Error('Invalid history directory');
      const pattern = new RegExp('^rollout-' + day + 'T\\d\\d-\\d\\d-\\d\\d-' + suffix + '\\.jsonl(?:\\.zst)?$');
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !pattern.test(entry.name)) continue;
        if (found) throw new Error('Ambiguous history');
        found = join(dir, entry.name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (!found) throw new Error('Missing history');
  return found;
}

async function stamp(path: string) {
  if (await realpath(path) !== path) throw new Error('History path changed');
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile()) throw new Error('Invalid history file');
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join('/');
}

// Offsets refer to decoded JSONL bytes, including newlines. Never decode
// payloads past the retained boundary, even if a zstd block straddles it.
async function* chunks(path: string, limit: number) {
  const compressed = path.endsWith('.zst');
  const file = createReadStream(path, { end: compressed ? undefined : limit - 1, highWaterMark: 128 * 1024 });
  const decoder = compressed ? createZstdDecompress({ chunkSize: 128 * 1024 }) : undefined;
  if (decoder) file.on('error', err => decoder.destroy(err)).pipe(decoder);
  try {
    for await (const buf of decoder ?? file) {
      const data: Buffer = buf.subarray(0, limit);
      yield data;
      limit -= data.length;
      if (!limit) return;
    }
  } finally { decoder?.destroy(); file.destroy(); }
}

async function metadata(path: string, bytes: number): Promise<RolloutMeta> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks(path, Math.min(bytes, 1024 * 1024))) {
    const end = chunk.indexOf(10);
    if (end < 0) { parts.push(chunk); continue; }
    parts.push(chunk.subarray(0, end));
    const row = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (row?.type === 'session_meta' && row.payload) return row.payload;
    break;
  }
  throw new Error('Invalid history header');
}

export async function resolveHistory(root: string, thread: string, version: string, active: RolloutMeta) {
  const seen = new Set([version]);
  const history: HistorySlice[] = [];
  let meta = active;
  while (meta.history_base != null) {
    const base = link(meta.history_base);
    if (!base || seen.has(base.version) || history.length >= 32) throw new Error('Invalid history chain');
    seen.add(base.version);
    const rollout = await locate(root, thread, base.version);
    const before = await stamp(rollout);
    meta = await metadata(rollout, base.bytes);
    if (meta.id !== thread || !sameCreator(meta, active)) throw new Error('History identity mismatch');
    history.push({ ...base, rollout, stamp: before });
  }
  return history.reverse();
}

// Consumers must discard all inherited observations on failure. Checking
// both coordinates also catches a valid newline at the wrong record.
export async function* historyChunks(slice: HistorySlice) {
  if (await stamp(slice.rollout) !== slice.stamp) throw new Error('History changed');
  let bytes = 0, lines = 0, last: number | undefined;
  for await (const chunk of chunks(slice.rollout, slice.bytes)) {
    bytes += chunk.length;
    last = chunk.at(-1);
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, i + 1)) lines++;
    yield chunk;
  }
  if (last !== 10 || bytes !== slice.bytes || lines !== slice.lines || await stamp(slice.rollout) !== slice.stamp) {
    throw new Error('History boundary mismatch');
  }
}
