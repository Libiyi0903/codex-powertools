import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { join, toNamespacedPath } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { LocalIndex, localOwner } from '../../src/adapters/local-session/usage-index.ts';
import { localSource } from '../../src/backend/overview/local-usage-controller.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';

const salt = 'random-session-key';
const owner = localOwner(salt, 'account-A', 'member-A');
const timestamp = new Date(Date.now() - 15_000).toISOString();
const at = Date.parse(timestamp);
function usage(response_id: string, turn_id: string, extra = {}) {
  return { timestamp, type: 'token_usage_record', payload: {
    thread_id: threadA, turn_id, response_id, model: 'gpt-6.3-astra',
    usage: { input_tokens: 40, cached_input_tokens: 10, cache_write_input_tokens: 0,
      output_tokens: 2, total_tokens: 42 }, ...extra,
  } };
}
function event(type: string, turn_id: string, extra = {}) {
  return { timestamp, type: 'event_msg', payload: { type, turn_id, ...extra } };
}
function lines(...rows: unknown[]) { return rows.map(r => JSON.stringify(r) + '\n').join(''); }

async function fixture(t: TestContext) {
  // Node runs after hooks FIFO. Release both WAL handles before tempdir cleanup.
  t.after(() => { state.close(); history.close(); });
  const home = await tempdir(t);
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  state.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path, creator_account_id, creator_user_id)');
  history.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_turns (thread_id, turn_id, status, completed_at, duration_ms, error_json);' +
    'CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
  const index = new LocalIndex(home, salt, owner);
  function offset(length: number, version = threadA) {
    history.prepare('INSERT OR REPLACE INTO thread_history_projection_state VALUES (?, ?)').run(version, length);
  }
  function file(body: string, options: { archived?: boolean; version?: string; meta?: object; projected?: number } = {}) {
    const dir = options.archived ? join(home, 'archived_sessions') : join(home, 'sessions', '2026', '12', '19');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'rollout-2026-12-19T14-05-00-' + threadA +
      (options.version ? '_' + options.version : '') + '.jsonl');
    const text = lines({ type: 'session_meta', payload: { id: threadA, creator_account_id: 'account-A',
      creator_user_id: 'member-A', account_scoped: true, ...options.meta } }) + body;
    if (options.archived) writeFileSync(path + '.zst', zstdCompressSync(text));
    else writeFileSync(path, text);
    state.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,?,?)').run(threadA, toNamespacedPath(path), 'account-A', 'member-A');
    offset(options.projected ?? Buffer.byteLength(text), options.version);
    return options.archived ? path + '.zst' : path;
  }
  function turn(id: string, status = 'completed', version = threadA) {
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)').run(version, id, status,
      Math.floor(at / 1000), 4321, JSON.stringify({ codexErrorInfo: 'serverOverloaded', message: 'secret' }));
  }
  return { home, index, state, history, offset, file, turn };
}

test('active version, older generations and compressed archive use their own projection keys, without double counting', async t => {
  const { file, turn, index } = await fixture(t);
  file(lines(usage('a', 'old'), usage('a', 'old'), event('token_count', 'old', { total_tokens: 10000 }),
    event('task_started', 'forwarded'), event('turn_aborted', 'forwarded'),
    event('raw_response_completed', 'other', { guardian: {}, response_id: 'forwarded-only' })));
  turn('old', 'interrupted');
  file(lines(usage('b', 'new'), { type: 'compacted', payload: { compaction_response_id: 'b',
    latest_token_usage_record: usage('b', 'new') } }, usage('g', 'approval'),
    event('raw_response_completed', 'approval', { guardian: { private: 'secret' }, response_id: 'g' })),
  { archived: true, version: threadB, meta: { parent_thread_id: 'parent' } });
  turn('new', 'completed', threadB);
  turn('approval', 'completed', threadB);
  turn('failure-without-usage', 'failed', threadB);
  const data = await index.read(Date.now());
  assert.equal(data.partial, false);
  const w = summarizeLocal(data, Date.now()).ranges.week!;
  assert.deepEqual([w.requests, w.children, w.compactions, w.guardians, w.tokens, w.cache], [2, 1, 1, 1, 84, 20]);
  assert.deepEqual([w.completed, w.failed, w.interrupted], [1, 1, 1]);
  assert.deepEqual(w.errors[0], { status: 'failed', model: null, error: '服务繁忙',
    durationMs: 4321, at: Math.floor(at / 1000) * 1000 });
  assert.doesNotMatch(JSON.stringify(data), /secret|parent|old|approval|member-A|account-A|019cf000|rollout-/);
});

test('identical observations copied to a later version keep one response and one terminal event', async t => {
  const { file, turn, index } = await fixture(t);
  const body = lines(usage('r', 't'));
  file(body);
  turn('t');
  file(body, { version: threadB });
  turn('t', 'completed', threadB);
  const data = await index.read(Date.now());
  assert.deepEqual([data.partial, data.responses.length, data.turns.length], [false, 1, 1]);
});

test('only a matched start and end in the unprojected tail can repair an absent turn', async t => {
  const { file, index, turn, offset } = await fixture(t);
  file(lines(usage('o', 'root')));
  turn('root');
  const path = file(lines(event('task_started', 'root'), event('task_complete', 'root'),
    event('task_started', 'lag'), usage('a', 'lag'), event('task_complete', 'lag', { error: { message: 'secret' } }),
    event('task_complete', 'orphan'), usage('b', 'orphan'), event('task_started', 'open')),
  { version: threadB, projected: 10 });
  const diag: Record<string, number> = {};
  const data = await index.read(Date.now(), diag);
  assert.deepEqual([data.projectionLag, diag.terminalFallback, diag.missingTurn], [true, 1, 1]);
  assert.deepEqual(data.pendingUsageAt, [at]);
  assert.equal(data.missingUsageAt, undefined);
  assert.deepEqual(data.turns.map(t => t.status).sort(), ['completed', 'failed']);
  assert.equal(data.responses.length, 2);
  assert.equal(data.turns.find(x => x.status === 'failed')?.durationMs, null);
  offset(readFileSync(path).length, threadB);
  const caughtUp = await index.read(Date.now());
  assert.deepEqual([caughtUp.turns.length, caughtUp.responses.length], [1, 1]);
  assert.deepEqual(caughtUp.missingUsageAt, [at, at]);
  assert.equal(caughtUp.pendingUsageAt, undefined);
});

test('ordinary lag with visible usage, a complete fallback, or non-usage events never signals a gap', async t => {
  const { file, index, turn } = await fixture(t);
  turn('visible');
  file(lines(usage('a', 'visible'), event('task_started', 'done'), usage('b', 'done'),
    event('task_complete', 'done'), event('task_started', 'new')), { projected: 3, archived: true });
  const data = await index.read(Date.now());
  const week = summarizeLocal(data, Date.now()).ranges.week!;
  assert.equal(data.projectionLag, true);
  assert.equal(data.partial, false);
  assert.equal(week.requests, 2);
  assert.equal(week.completed, 2);
  assert.ok(!week.pendingUsage && !week.missingUsage);
});

test('the exact usage byte boundary separates pending from omitted and a subsequent projection clears the warning', async t => {
  const { file, index, turn, offset } = await fixture(t);
  const path = file(lines(event('task_started', 't', { detail: '多字节' }), usage('r', 't')));
  const end = readFileSync(path).length;
  appendFileSync(path, lines(event('task_started', 'other')));
  const read = async () => summarizeLocal(await index.read(Date.now()), Date.now()).ranges.week!;
  offset(end - 1);
  const pending = await read();
  assert.ok(pending.pendingUsage && !pending.missingUsage);
  offset(end);
  const excluded = await read();
  assert.ok(!excluded.pendingUsage && excluded.missingUsage);
  turn('t');
  const restored = await read();
  assert.ok(!restored.pendingUsage && !restored.missingUsage);
  assert.equal(restored.requests, 1);
});

test('an approval, a recovered duplicate and an unfinished tail do not prove loss of measured usage', async t => {
  const { file, index, turn } = await fixture(t);
  file(lines(usage('r', 'one'), usage('g', 'approval'), usage('copy', 'two', { usage: {} })));
  file(lines(event('raw_response_completed', 'approval', { guardian: {}, response_id: 'g' }),
    usage('r', 'one'), usage('copy', 'two')) + '{"type":"token_usage_record"', { version: threadB });
  turn('one', 'completed', threadB);
  turn('two', 'completed', threadB);
  const data = await index.read(Date.now());
  assert.equal(data.responses.length, 2);
  assert.equal(data.missingUsageAt, undefined);
  assert.equal(data.pendingUsageAt, undefined);
  assert.equal(data.partial, true);
});

test('only conflicting responses and invalid metering in the selected window warrant a warning', async t => {
  const { file, index, turn } = await fixture(t);
  turn('t');
  const old = new Date(at - 10 * 86400000).toISOString();
  for (const rows of [
    [usage('bad', 't', { usage: { input_tokens: -1 } })],
    [usage('conflict', 't'), usage('conflict', 't', { model: 'gpt-6-luna' })],
  ]) {
    file(lines(...rows.map(r => ({...r, timestamp: old})), usage('good', 't')));
    const view = summarizeLocal(await index.read(Date.now()), Date.now());
    assert.equal(view.ranges.month!.missingUsage, true);
    assert.ok(!view.ranges.week!.missingUsage);
    assert.equal(view.ranges.month!.requests, 1);
    assert.doesNotMatch(JSON.stringify(view), /missingUsageAt|pendingUsageAt|conflict|endByte/);
  }
});

test('exclude unverifiable headers, mismatched owners and unsafe pointers even after caching', async t => {
  const { file, index, home, turn, state } = await fixture(t);
  const body = lines(usage('a', 'turn'));
  turn('turn');
  file(body);
  assert.equal((await index.read(Date.now())).responses.length, 1);
  for (const owner2 of [localOwner('other', 'account-A', 'member-A'), localOwner(salt, 'account-A', 'member-B'),
      localOwner(salt, 'account-B', 'member-A')]) {
    const other = new LocalIndex(home, salt, owner2);
    assert.equal((await other.read(Date.now())).responses.length, 0);
  }
  await assert.rejects(new LocalIndex(home, salt, { binding: owner.binding }).read(Date.now()));
  for (const meta of [{ id: threadB }, { creator_user_id: 'member-B' }, { account_scoped: false }]) {
    file(body, { meta });
    const data = await index.read(Date.now());
    assert.deepEqual([data.partial, data.turns.length, data.responses.length], [true, 0, 0]);
  }
  file(body);
  state.exec("UPDATE threads SET rollout_path = 'untrusted.jsonl'");
  const data = await index.read(Date.now());
  assert.deepEqual([data.partial, data.turns.length, data.responses.length], [true, 0, 0]);
});

test('skip wrong thread, conflicts, invalid units and malformed tail; replace cached rows on append and truncate', async t => {
  const { file, index, turn, offset } = await fixture(t);
  turn('turn');
  const original = usage('a', 'turn');
  const path = file(lines({ type: 'response_item', payload: { content: '甲'.repeat(200000) } }, original,
    usage('conflict', 'turn'), usage('conflict', 'turn', { model: 'gpt-6-luna' }),
    usage('wrong', 'turn', { thread_id: threadB }), usage('invalid', 'turn', { usage: { input_tokens: -1 } })));
  const first = await index.read(Date.now());
  assert.equal(first.partial, true);
  assert.equal(first.responses.length, 1);
  assert.deepEqual(await index.read(Date.now()), first);
  appendFileSync(path, lines(usage('b', 'turn', { model: 'private/location' })) + '{"unfinished"');
  offset(readFileSync(path).length);
  const second = await index.read(Date.now());
  assert.equal(second.partial, true);
  assert.deepEqual(second.responses.map(row => row.model), ['gpt-6.3-astra', null]);
  file(lines(usage('c', 'turn', { model: 'gpt-6-luna' })));
  const last = await index.read(Date.now());
  assert.deepEqual([last.partial, last.responses.length, last.responses[0]?.model], [false, 1, 'gpt-6-luna']);
});

test('real worker returns only summaries over live WAL databases and fails closed on missing schemas', async t => {
  const { file, home, turn, history } = await fixture(t);
  file(lines(usage('secret-response', 'turn')));
  turn('turn');
  const source = localSource(home, salt)(owner);
  try {
    const view = await source.read();
    assert.equal(view.state, 'ready');
    assert.equal(view.ranges.week?.requests, 1);
    assert.equal(view.byOrigin, undefined, 'desktop scans only need the combined ranges');
    assert.doesNotMatch(JSON.stringify(view), /secret|member-A|account-A|019cf000|rollout-|binding/);
    history.exec('DROP TABLE thread_turns');
    assert.deepEqual(await source.read(), { state: 'unavailable' });
  } finally { source.close(); }
  const empty = await tempdir(t);
  const missing = localSource(empty, salt)(owner);
  try {
    assert.deepEqual(await missing.read(), { state: 'unavailable' });
    assert.ok(!existsSync(join(empty, 'state_5.sqlite')));
  } finally { missing.close(); }
});
