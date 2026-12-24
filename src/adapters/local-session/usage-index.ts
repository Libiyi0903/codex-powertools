import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { LocalDataset, LocalOrigin } from '../../contracts/local-usage.ts';
import { combineOrigin, RolloutCache, UnscopedFile } from './usage-records.ts';
import type { Creator, UsageRow } from './usage-records.ts';

type Thread = Creator & { path: string };
type File = { path: string; thread: string; version: string };
type Turn = { thread_id: string; turn_id: string; completed_at: number | null;
  status: string; duration_ms: number | null; category: string | null };
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const rollout = new RegExp('^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(' + uuid + ')(?:_(' + uuid + '))?\\.jsonl(?:\\.zst)?$');
const failures = new Map([
  ['serverOverloaded', '服务繁忙'], ['usageLimitExceeded', '超出用量限制'], ['unauthorized', '授权失败'],
  ['contextWindowExceeded', '上下文已满'], ['internalServerError', '服务内部错误'],
  ['responseStreamConnectionFailed', '响应连接失败'], ['responseStreamDisconnected', '响应连接中断'],
  ['responseTooManyFailedAttempts', '多次尝试失败'], ['sandboxError', '沙箱错误'],
]);

// Same two independent, process-salted comparison keys as desktop-quota.ts.
// The raw creator fields never leave this background reader.
export function localOwner(salt: string, account: string, user: string): Required<QuotaOwner> {
  const hash = (value: string) => createHash('sha256').update(salt + ':' + value).digest('hex');
  return { binding: hash(account), member: hash(JSON.stringify(['member', user])) };
}

function database<T>(home: string, name: string, read: (db: DatabaseSync) => T): T {
  const path = join(home, name);
  if (realpathSync.native(path) !== path) throw new Error('Unexpected database path');
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 100 });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
    return read(db);
  } finally { db.close(); }
}

function inventory(home: string, salt: string, owner: QuotaOwner) {
  if (!owner.binding || !owner.member || !salt) throw new Error('Missing member');
  return database(home, 'state_5.sqlite', db => {
    const result = new Map<string, Thread>();
    const stmt = db.prepare('SELECT id, rollout_path, creator_account_id, creator_user_id FROM threads');
    for (const row of stmt.iterate()) {
      const { id, rollout_path: path, creator_account_id: account, creator_user_id: user } = row;
      if (typeof id !== 'string' || typeof path !== 'string' || typeof account !== 'string' ||
          typeof user !== 'string' || !user || !account) continue;
      const pair = localOwner(salt, account, user);
      if (pair.binding !== owner.binding || pair.member !== owner.member) continue;
      result.set(id, { account, user, path: normalize(path.replace(/^\\\\\?\\/, '')).replace(/\.zst$/, '') });
    }
    return result;
  });
}

// A CLI caller may supply any thread id. Require both the verified active
// index entry and the actual file header before exposing even derived totals.
// The path comes from resolveThread's session-tree validation, never the CLI.
export function ownedRollout(home: string, salt: string, owner: QuotaOwner, thread: string, path: string): boolean {
  const entry = inventory(home, salt, owner).get(thread);
  if (!entry || entry.path !== path || realpathSync.native(path) !== path) return false;
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.allocUnsafe(1024 * 1024);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, size).indexOf(10);
    if (end < 0) return false;
    const row = JSON.parse(bytes.toString('utf8', 0, end));
    const meta = row?.payload;
    return row?.type === 'session_meta' && meta?.id === thread && meta.account_scoped === true &&
      meta.creator_account_id === entry.account && meta.creator_user_id === entry.user;
  } finally { closeSync(fd); }
}

// Never open a path supplied by the database. Enumerate only the two known
// storage layouts, check the authoritative pointer, and preserve older files
// after a revert: the requests in those files already consumed tokens.
function candidates(home: string, threads: Map<string, Thread>) {
  const paths = new Map<string, File>();
  const active = new Set<string>();
  const conflicts = new Set<string>();
  function visit(dir: string, depth: number) {
    if (realpathSync.native(dir) !== dir) throw new Error('Unexpected directory');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth && (depth === 3 ? /^\d{4}$/ : /^\d\d$/).test(entry.name)) {
        visit(path, depth - 1);
      }
      if (!entry.isFile()) continue;
      const match = rollout.exec(basename(path));
      const thread = match?.[1];
      if (!thread || !threads.has(thread)) continue;
      const version = match[2] ?? thread;
      if (paths.has(version)) conflicts.add(version);
      paths.set(version, { thread, version, path });
    }
  }
  for (const key of ['sessions', 'archived_sessions']) {
    const dir = join(home, key);
    if (existsSync(dir)) visit(dir, key === 'sessions' ? 3 : 0);
  }
  for (const version of conflicts) paths.delete(version);
  for (const { path, thread } of paths.values()) {
    if (path.replace(/\.zst$/, '') === threads.get(thread)?.path) active.add(thread);
  }
  return { files: [...paths.values()].filter(f => active.has(f.thread)), active, conflict: conflicts.size > 0 };
}

// thread_turns.thread_id is the *rollout version* for paginated history.
// An index may lag the writer. Never attach an orphan by timestamp or copy
// a tool's status to a model, and never query the message or tool payloads.
function projections(home: string, files: File[], since: number) {
  return database(home, 'thread_history_1.sqlite', db => {
    const selected = new Set(files.map(f => f.version));
    const offsets = new Map<string, number>();
    const indexedIds = new Set<string>();
    const turns = new Map<string, Map<string, Turn>>();
    for (const row of db.prepare('SELECT thread_id,next_rollout_byte_offset FROM thread_history_projection_state').iterate()) {
      if (typeof row.thread_id === 'string' && selected.has(row.thread_id) && typeof row.next_rollout_byte_offset === 'number') {
        offsets.set(row.thread_id, row.next_rollout_byte_offset);
      }
    }
    const stmt = db.prepare("SELECT thread_id,turn_id,status,completed_at,duration_ms," +
      " CASE WHEN status='failed' AND json_valid(error_json) THEN json_extract(error_json,'$.codexErrorInfo') END category" +
      ' FROM thread_turns WHERE completed_at >= ? OR completed_at IS NULL');
    for (const row of stmt.iterate(Math.floor(since / 1000))) {
      const turn = row as unknown as Turn;
      if (typeof turn.turn_id !== 'string') continue;
      indexedIds.add(turn.turn_id);
      if (!selected.has(turn.thread_id)) continue;
      let map = turns.get(turn.thread_id);
      if (!map) turns.set(turn.thread_id, map = new Map());
      map.set(turn.turn_id, turn);
    }
    return { offsets, turns, indexedIds };
  });
}

type Located = { row: UsageRow; thread: string; origin?: LocalOrigin };
function same(a: Located, b: Located) {
  const x = a.row, y = b.row;
  return a.thread === b.thread && x.child === y.child && x.turn === y.turn && x.at === y.at && x.input === y.input &&
    x.cache === y.cache && x.output === y.output && x.writes === y.writes && x.model === y.model;
}

export class LocalIndex {
  readonly #cache = new RolloutCache();
  readonly #home: string;
  readonly #salt: string;
  readonly #owner: QuotaOwner;
  constructor(home: string, salt: string, owner: QuotaOwner) {
    this.#home = realpathSync.native(home);
    this.#salt = salt;
    this.#owner = { ...owner };
  }

  async read(now: number, diagnostics?: Record<string, number>): Promise<LocalDataset> {
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - 35); // 30 calendar days plus the latest seven-day view.
    const since = from.getTime();
    const threads = inventory(this.#home, this.#salt, this.#owner);
    const { files, active, conflict } = candidates(this.#home, threads);
    const { offsets, turns, indexedIds } = projections(this.#home, files, since);
    const result: LocalDataset = { responses: [], turns: [], partial: false };
    const count = (key: string, n = 1) => {
      if (diagnostics) diagnostics[key] = (diagnostics[key] ?? 0) + n;
    };
    const issue = (key: string, n = 1) => {
      result.partial = true;
      if (key === 'unscopedFile') result.unscoped = true;
      count(key, n);
    };
    if (!threads.size) { result.noFiles = true; issue('noThreads'); }
    if (conflict) issue('ambiguousVersion');
    if (threads.size !== active.size) issue('missingFile', threads.size - active.size);
    const valid = new Map<string, string>();
    const turnOrigins = new Map<string, LocalOrigin>();
    const ids = new Map<string, Located | null>();
    const skipped: { id: string; at: number; pending: boolean }[] = [];
    const guardians = new Set<string>(), compactions = new Set<string>();
    const keep = new Set<string>();
    for (const { path, thread, version } of files) {
      try {
        if (!turns.has(version) && statSync(path).mtimeMs < since) continue;
        const data = await this.#cache.read(path, thread, threads.get(thread)!);
        count('verifiedFiles');
        keep.add(path);
        if (data.partial) issue('incompleteFile');
        const offset = offsets.get(version);
        // The writer appends many non-usage events. A byte difference alone
        // is diagnostic only, even when the entire tail is still unindexed.
        if (offset !== data.bytes) {
          result.projectionLag = true;
          count('projectionLag');
        }
        if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset > data.bytes) {
          issue('unverifiedProjection');
          continue;
        }
        valid.set(version, thread);
        let projected = turns.get(version);
        if (!projected) turns.set(version, projected = new Map());
        // Finished projections intentionally omit forwarded events. Only fill
        // an unprojected tail with an explicit start/end pair from this file.
        if (offset < data.bytes) {
          for (const [id, end] of data.ended) {
            if (!end || end.endByte <= offset || !data.started.has(id) || end.at < since || end.at >= now) continue;
            const turn = projected.get(id);
            if (turn?.completed_at != null || (!turn && indexedIds.has(id))) continue;
            projected.set(id, { thread_id: version, turn_id: id, status: end.status,
              completed_at: end.at / 1000, duration_ms: null, category: null });
            indexedIds.add(id);
            count('terminalFallback');
          }
        }
        for (const id of data.guardians) guardians.add(id);
        for (const id of data.compactions) compactions.add(id);
        for (const [turn, origin] of data.origins) {
          if (!projected.has(turn)) continue;
          const key = thread + '/' + turn;
          turnOrigins.set(key, combineOrigin(turnOrigins.get(key), origin)!);
        }
        for (const row of data.invalidUsage) {
          if (row.at < since || row.at >= now) continue;
          count('invalidUsage');
          skipped.push({ id: row.id, at: row.at, pending: row.endByte > offset });
        }
        for (const row of data.rows) {
          if (row.at < since || row.at >= now) continue;
          if (!projected.has(row.turn)) {
            count('missingTurn');
            skipped.push({ id: row.id, at: row.at, pending: row.endByte > offset });
            continue;
          }
          const next = { row, thread, origin: row.origin };
          const previous = ids.get(row.id);
          if (previous === undefined) ids.set(row.id, next);
          else if (!previous || !same(previous, next)) {
            if (previous) skipped.push({ id: row.id, at: previous.row.at, pending: false });
            skipped.push({ id: row.id, at: row.at, pending: false });
            ids.set(row.id, null);
            count('conflictingResponse');
          } else previous.origin = combineOrigin(previous.origin, row.origin);
        }
      } catch (err) { issue(err instanceof UnscopedFile ? 'unscopedFile' : 'unverifiedFile'); }
    }
    this.#cache.retain(keep);
    // A valid copy can arrive from another file version. Resolve omissions
    // only after deduplication and after all approval markers have been read.
    for (const { id, at, pending } of skipped) {
      if (ids.get(id) || guardians.has(id)) continue;
      if (pending) (result.pendingUsageAt ??= []).push(at);
      else (result.missingUsageAt ??= []).push(at);
    }
    // Projection joins are version-specific. A copied record in a later
    // version still belongs to the same logical thread and turn.
    const classifications = new Map<string, { guardianOnly: boolean; model: string | null; origin: LocalOrigin }>();
    for (const [id, item] of ids) {
      if (!item) continue;
      const { row, thread } = item;
      const turn = thread + '/' + row.turn;
      const guardian = guardians.has(id);
      const previous = classifications.get(turn);
      const origin = combineOrigin(item.origin, turnOrigins.get(turn)) ?? 'unknown';
      classifications.set(turn, {
        origin: combineOrigin(previous?.origin, origin)!,
        guardianOnly: guardian && (previous?.guardianOnly ?? true),
        model: previous && previous.model !== row.model ? null : row.model,
      });
      result.responses.push({ at: row.at, model: row.model, input: row.input, cache: row.cache, origin,
        writes: row.writes, output: row.output, child: row.child, guardian, compaction: compactions.has(id) });
    }
    const ended = new Set<string>();
    for (const [version, thread] of valid) for (const turn of turns.get(version)!.values()) {
      const key = thread + '/' + turn.turn_id;
      const status = turn.status, meta = classifications.get(key);
      if (meta?.guardianOnly || typeof turn.completed_at !== 'number') continue;
      const at = turn.completed_at * 1000;
      if (at < since || at >= now) continue;
      if (status !== 'completed' && status !== 'interrupted' && status !== 'failed') {
        issue('unknownStatus');
        continue;
      }
      const event = key + '/' + at + '/' + status;
      if (ended.has(event)) continue;
      ended.add(event);
      result.turns.push({ at, status, model: meta?.model ?? null, origin: meta?.origin ?? turnOrigins.get(key) ?? 'unknown',
        durationMs: typeof turn.duration_ms === 'number' && turn.duration_ms >= 0 ? turn.duration_ms : null,
        error: status === 'failed' ? failures.get(turn.category ?? '') ?? '其他错误' : null });
    }
    return result;
  }
}
