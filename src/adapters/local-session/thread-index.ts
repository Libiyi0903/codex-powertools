import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path';

export type Workspace = { threadId: string; cwd: string; label: string; rollout: string };
export type Resolution =
  | { state: 'bound'; workspace: Workspace }
  | { state: 'unsupported-id' | 'not-found' | 'ambiguous-file' | 'invalid-meta' | 'unavailable' };

const threadPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function under(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// A desktop thread is a UUIDv7. Resolve only that thread, including sessions
// started close to midnight. Never fall back to a recent or similarly named file.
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
      const pattern = new RegExp('^rollout-' + day + 'T\\d{2}-\\d{2}-\\d{2}-' + id + '\\.jsonl$');
      for (const entry of await readdir(canonical, { withFileTypes: true })) {
        if (entry.isFile() && pattern.test(entry.name)) paths.push(join(canonical, entry.name));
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
    const path = join(await realpath(home), 'state_5.sqlite');
    if (await realpath(path) !== path) return false;
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 100 });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ? AND archived = 0').get(workspace.threadId);
      if (typeof row?.rollout_path !== 'string') return false;
      const indexed = normalize(row.rollout_path.replace(/^\\\\\?\\/, ''));
      const samePath = process.platform === 'win32' ? indexed.toLowerCase() === workspace.rollout.toLowerCase() : indexed === workspace.rollout;
      return samePath && await realpath(workspace.rollout) === workspace.rollout;
    } finally { db.close(); }
  } catch { return false; }
}

// Only unversioned, active rollouts resolved below are eligible. The projection
// and its last completed turn must both end exactly at the reader's EOF.
export async function verifyCompletedTurn(workspace: Workspace, turn: string, bytes: number, home = codexHome()) {
  if (!threadPattern.test(workspace.threadId) || !turn || !Number.isSafeInteger(bytes) || bytes <= 0) return false;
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
        ORDER BY t.rollout_ordinal DESC LIMIT 1`).get(workspace.threadId);
      return row?.turn_id === turn && row.status === 'completed' && typeof row.completed_at === 'number' &&
        row.rollout_end_byte_offset === bytes && row.next_rollout_byte_offset === bytes;
    } finally { db.close(); }
  } catch { return false; }
}

export async function resolveThread(rawId: string, home = codexHome()): Promise<Resolution> {
  if (!threadPattern.test(rawId)) return { state: 'unsupported-id' };
  const threadId = rawId.toLowerCase();
  try {
    const root = await realpath(join(home, 'sessions'));
    const found = await candidates(root, threadId);
    if (!found[0]) return { state: 'not-found' };
    if (found.length !== 1) return { state: 'ambiguous-file' };
    const file = await realpath(found[0]);
    if (!under(root, file)) return { state: 'invalid-meta' };
    const row = await header(file) as { type?: string; payload?: { id?: string; cwd?: unknown } } | null;
    const cwd = row?.payload?.cwd;
    if (row?.type !== 'session_meta' || row.payload?.id !== threadId ||
        typeof cwd !== 'string' || !isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd)) {
      return { state: 'invalid-meta' };
    }
    const directory = normalize(cwd);
    return {
      state: 'bound',
      workspace: { threadId, cwd: directory, label: basename(directory) || directory, rollout: file },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'not-found' };
    return { state: error instanceof SyntaxError ? 'invalid-meta' : 'unavailable' };
  }
}
