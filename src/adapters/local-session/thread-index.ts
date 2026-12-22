import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { resolveHistory, threadPattern } from './rollout-history.ts';
import type { HistorySlice, RolloutMeta } from './rollout-history.ts';

export type Workspace = {
  threadId: string; cwd: string; label: string; rollout: string;
  history?: HistorySlice[]; historyIncomplete?: boolean;
};
export type Resolution =
  | { state: 'bound'; workspace: Workspace }
  | { state: 'unsupported-id' | 'not-found' | 'ambiguous-file' | 'invalid-meta' | 'unavailable' };

function under(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function rolloutName(file: string, threadId: string) {
  const name = basename(file);
  const match = /^rollout-(\d{4}-\d\d-\d\d)T\d\d-\d\d-\d\d-([a-f0-9-]+)(?:_([a-f0-9-]+))?\.jsonl$/.exec(name);
  if (!match || match[2] !== threadId || (match[3] && !threadPattern.test(match[3]))) return null;
  return { name, day: match[1]!, version: match[3] ?? threadId };
}

// A revision can live under a different date from the thread. Only the
// desktop index can choose between versions, including a revert to the first.
// undefined means a home without an index, null means no active row.
async function indexedRollout(home: string, threadId: string) {
  const path = join(home, 'state_5.sqlite');
  try {
    if (!(await lstat(path)).isFile() || await realpath(path) !== path) throw new Error('Invalid index');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 100 });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? AND archived = 0').get(threadId);
    if (!row) return null;
    if (typeof row.rollout_path !== 'string') throw new Error('Missing rollout path');
    const indexed = normalize(row.rollout_path.replace(/^\\\\\?\\/, ''));
    const parsed = rolloutName(indexed, threadId);
    if (!parsed) throw new Error('Invalid rollout name');
    // Reconstruct a local path inside the session tree before any file access.
    const expected = join(home, 'sessions', ...parsed.day.split('-'), parsed.name);
    if (!isAbsolute(indexed) || relative(expected, indexed) !== '') throw new Error('Invalid rollout path');
    return expected;
  } finally { db.close(); }
}

// Legacy homes without an index can bind a single original rollout only.
async function candidates(root: string, id: string): Promise<string[]> {
  const date = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16));
  const days = new Set([date.toISOString().slice(0, 10), date.toLocaleDateString('sv-SE')]);
  const paths: string[] = [];
  for (const day of days) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
    const dir = join(root, ...day.split('-'));
    try {
      const canonical = await realpath(dir);
      if (!under(root, canonical)) throw new Error('Outside session tree');
      for (const entry of await readdir(canonical, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const parsed = rolloutName(entry.name, id);
        if (parsed?.day !== day) continue;
        if (parsed.version !== id) throw new Error('Revision requires an index');
        paths.push(join(canonical, entry.name));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return paths;
}

// Only parse the first record. A bounded read avoids scanning the conversation
// for every UI refresh and keeps large tool results out of the binding layer.
async function header(file: string): Promise<unknown> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await handle.read(buffer, offset, 32 * 1024, offset);
      if (!bytesRead) break;
      const end = buffer.subarray(0, offset + bytesRead).indexOf(10, offset);
      if (end !== -1) return JSON.parse(buffer.toString('utf8', 0, end));
      offset += bytesRead;
    }
    return null;
  } finally {
    await handle.close();
  }
}

export function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

// 分支切换前，按当前线程核对索引是否仍指向已验证的活动文件。
export async function verifyWorkspaceIndex(workspace: Workspace, home = codexHome()): Promise<boolean> {
  if (!threadPattern.test(workspace.threadId)) return false;
  try {
    const indexed = await indexedRollout(await realpath(home), workspace.threadId);
    return indexed === workspace.rollout && await realpath(workspace.rollout) === workspace.rollout;
  } catch { return false; }
}

// History keys are rollout versions, not always the logical thread ID. The projection
// and its last completed turn must both end exactly at the reader's EOF.
export async function verifyCompletedTurn(workspace: Workspace, turn: string, bytes: number, home = codexHome()) {
  if (!threadPattern.test(workspace.threadId) || !turn || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
  const parsed = rolloutName(workspace.rollout, workspace.threadId);
  if (!parsed) return false;
  try {
    const path = join(await realpath(home), 'thread_history_1.sqlite');
    if (await realpath(path) !== path) return false;
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 100 });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      const row = db.prepare(`
        SELECT t.turn_id, t.status, t.completed_at, t.rollout_end_byte_offset, p.next_rollout_byte_offset
        FROM thread_turns t JOIN thread_history_projection_state p ON p.thread_id = t.thread_id
        WHERE t.thread_id = ? AND NOT EXISTS (
          SELECT 1 FROM thread_turns a WHERE a.thread_id = t.thread_id
          AND (a.status = 'inProgress' OR a.completed_at IS NULL))
        ORDER BY t.rollout_ordinal DESC LIMIT 1`).get(parsed.version);
      return row?.turn_id === turn && row.status === 'completed' && typeof row.completed_at === 'number' &&
        row.rollout_end_byte_offset === bytes && row.next_rollout_byte_offset === bytes;
    } finally { db.close(); }
  } catch { return false; }
}

export async function resolveThread(rawId: string, home = codexHome()): Promise<Resolution> {
  if (!threadPattern.test(rawId)) return { state: 'unsupported-id' };
  const threadId = rawId.toLowerCase();
  try {
    const base = await realpath(home);
    const root = join(base, 'sessions');
    if (await realpath(root) !== root) return { state: 'unavailable' };
    const indexed = await indexedRollout(base, threadId);
    if (indexed === null) return { state: 'not-found' };
    const found = indexed === undefined ? await candidates(root, threadId) : [indexed];
    if (!found[0]) return { state: 'not-found' };
    if (found.length !== 1) return { state: 'ambiguous-file' };
    const file = await realpath(found[0]);
    if (file !== found[0] || !under(root, file) || !(await lstat(file)).isFile()) return { state: 'invalid-meta' };
    const row = await header(file) as { type?: string; payload?: RolloutMeta } | null;
    const cwd = row?.payload?.cwd;
    if (row?.type !== 'session_meta' || row.payload?.id !== threadId ||
        typeof cwd !== 'string' || !isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd)) {
      return { state: 'invalid-meta' };
    }
    const directory = normalize(cwd);
    const workspace: Workspace = { threadId, cwd: directory, label: basename(directory) || directory, rollout: file };
    if (row.payload.history_base != null) {
      try {
        workspace.history = await resolveHistory(root, threadId, rolloutName(file, threadId)!.version, row.payload);
      } catch { workspace.historyIncomplete = true; }
    }
    return { state: 'bound', workspace };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'not-found' };
    return { state: error instanceof SyntaxError ? 'invalid-meta' : 'unavailable' };
  }
}
