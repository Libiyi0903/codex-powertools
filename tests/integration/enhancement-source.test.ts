import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { LocalIndex, localOwner } from '../../src/adapters/local-session/usage-index.ts';
import { localSource } from '../../src/backend/overview/local-usage-controller.ts';
const salt = 'installation-salt', owner = localOwner(salt, 'private-account', 'private-member');
const turn = 'private-turn';
const timestamp = new Date(Date.now() - 15_000).toISOString();
function header(cwd: string, extra = {}) {
  return { type: 'session_meta', payload: { cwd, id: threadA, creator_account_id: 'private-account',
    creator_user_id: 'private-member', account_scoped: true, ...extra } };
}
function usage(id: string, cache = 18000, extra = {}) {
  return { timestamp, type: 'token_usage_record', payload: {
    thread_id: threadA, turn_id: turn, response_id: 'private-response-' + id, model: 'gpt-6.3-astra',
    usage: { input_tokens: 20000, cached_input_tokens: cache, output_tokens: 42, total_tokens: 20042 }, ...extra,
  } };
}
function event(type: string, extra = {}) {
  return { timestamp, type: 'event_msg', payload: { type, turn_id: turn, ...extra } };
}
function message(id: string) {
  return event('item_completed', { item: { type: 'AgentMessage', id, content: 'private-content' },
    started_at_ms: 10, completed_at_ms: 1000, content_token_count: 10 });
}
function jsonl(...rows: unknown[]) { return rows.map(row => JSON.stringify(row) + '\n').join(''); }
function noPrivate(data: unknown) {
  assert.doesNotMatch(JSON.stringify(data), /private-|Users|019cf000|creator_|response_id|turn_id|thread_id/);
}
const start = event('task_started');
const compact = { timestamp, type: 'compacted', payload: {} };
const context = { type: 'turn_context', payload: { turn_id: turn, cwd: 'C:/Users/private-dev/Work/Sample' } };
const guardian = event('raw_response_completed', { guardian: {}, response_id: 'private-response-guardian' });

test('session cache totals and paired trend survive repeated reads and zero hits', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'stream.jsonl');
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA });
  t.after(() => reader.close());
  const count = event('token_count', { info: { last_token_usage: usage('b', 0).payload.usage,
    total_token_usage: { input_tokens: 40000, cached_input_tokens: 18000, output_tokens: 84, total_tokens: 40084 } } });
  writeFileSync(rollout, jsonl(header(cwd), start, context, message('m1'), message('m2'), usage('a'), usage('a'),
    message('m3'), usage('b', 0), count));
  for (let i = 0; i < 2; i++) {
    const view = await reader.readBurst(() => true);
    assert.ok(typeof view === 'object');
    assert.deepEqual(view.total, { input:40000, cached:18000, output:84, total:40084 });
    assert.equal(view.last?.cached, 0);
    assert.deepEqual(view.trend.map(p => p.cache), [90, 90, 0]);
    assert.equal(view.responses, 2);
    noPrivate(view);
  }
  writeFileSync(rollout, jsonl(header(cwd), start, usage('new', 0)));
  const reset = await reader.read();
  assert.ok(typeof reset === 'object');
  assert.equal(reset.responses, 1);
  assert.equal(reset.total, null);
  assert.deepEqual(reset.trend, []);
});

test('session metrics count mirrored compactions once', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'stream.jsonl');
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA });
  t.after(() => reader.close());
  writeFileSync(rollout, jsonl(header(cwd), start, usage('a'), usage('compress'),
    { ...compact, payload: { compaction_response_id: 'private-response-compress', latest_token_usage_record: usage('a') } },
    event('item_completed', { item: { type: 'ContextCompaction', id: 'compact' } }), usage('b', 0)));
  const view = await reader.read();
  assert.ok(typeof view === 'object');
  assert.equal(view.compactions, 1);
  noPrivate(view);
});

test('session metrics count retained history and exclude abandoned entries and partial tails', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'child.jsonl'), parent = join(cwd, 'parent.jsonl');
  const prefix = jsonl(header(cwd), start, usage('kept'));
  writeFileSync(parent, prefix + jsonl(usage('discarded', 300)));
  const stats = statSync(parent, { bigint: true });
  const stamp = [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.size].join('/');
  const bytes = Buffer.byteLength(prefix);
  const history = [{ rollout: parent, version: threadA, bytes, lines: 3, stamp }];
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA, history });
  t.after(() => reader.close());
  const history_base = { thread_id: threadA, end_byte_offset: bytes, end_ordinal_exclusive: 3 };
  const active = { turn_id: 'private-active' };
  writeFileSync(rollout, jsonl(header(cwd, { history_base }), event('task_started', active), usage('new', 0, active)));
  async function checkResponses(expected: number) {
    const view = await reader.readBurst(() => true);
    assert.ok(typeof view === 'object');
    assert.equal(view.responses, expected);
    noPrivate(view);
  }
  await checkResponses(2);
  assert.ok(reader.matchesTurn(active.turn_id));
  const row = jsonl(usage('append', 500, active));
  appendFileSync(rollout, row.slice(0, -1));
  await checkResponses(2);
  assert.equal(reader.matchesTurn(active.turn_id), false);
  appendFileSync(rollout, '\n');
  await checkResponses(3);
  assert.ok(reader.matchesTurn(active.turn_id));
  appendFileSync(rollout, jsonl(usage('append', 1000, active)));
  await checkResponses(3);
});

test('local overview counts verified responses once and ships cache totals without per-response analysis', async t => {
  const home = await tempdir(t);
  const sessions = join(home, 'sessions'), archive = join(home, 'archived_sessions');
  mkdirSync(sessions); mkdirSync(archive);
  const prefix = 'rollout-2026-12-19T14-05-00-' + threadA;
  const path = join(sessions, prefix + '_' + threadB + '.jsonl');
  const older = jsonl(header(home), start, context, usage('a'), usage('a'), usage('b', 0), usage('c', 0),
    usage('guardian'), guardian, compact, usage('d'), usage('conflict'), usage('conflict', 0));
  const activeRows = [usage('a'), usage('other'), usage('unverified', 100, { turn_id: 'foreign' })];
  const active = jsonl(header(home), start, ...activeRows);
  writeFileSync(join(archive, prefix + '.jsonl.zst'), zstdCompressSync(older));
  writeFileSync(path, active);
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path, creator_account_id, creator_user_id)');
  state.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(threadA, path, 'private-account', 'private-member');
  state.close();
  const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_turns (thread_id, turn_id, status, completed_at, duration_ms, error_json);' +
    'CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
  for (const [version, bytes] of [[threadA, Buffer.byteLength(older)], [threadB, Buffer.byteLength(active)]] as const) {
    db.prepare('INSERT INTO thread_history_projection_state VALUES (?,?)').run(version, bytes);
    db.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)').run(version, turn, 'completed', Date.now() / 1000, 100, null);
  }
  db.close();
  const index = new LocalIndex(home, salt, owner);
  const now = Date.now();
  const plain = await index.read(now);
  const responses = plain.responses.filter(r => !r.guardian);
  assert.equal(responses.length, 5);
  assert.ok(responses.every(r => r.project === 'Sample'));
  assert.deepEqual(responses.map(r => r.cache).sort((a, b) => a - b), [0, 0, 18000, 18000, 18000]);
  const other = await new LocalIndex(home, salt, { ...owner, member: 'other' }).read(now);
  assert.deepEqual(other.responses, []);
  const source = localSource(home, salt)(owner);
  try {
    async function checkTotals(requests: number, cached: number) {
      const view = await source.read();
      assert.equal(view.state, 'ready');
      assert.equal(Object.hasOwn(view, 'cacheAnalysis'), false);
      noPrivate(view);
      assert.doesNotMatch(JSON.stringify(view), /"stream"|"seq"|"live"|"detailKey"/);
      const summary = view.ranges.week!;
      assert.equal(summary.requests, requests);
      assert.equal(summary.cache, cached);
      assert.equal(summary.modelStats[0]?.cache, cached);
    }
    await checkTotals(5, 54000);
    writeFileSync(path, jsonl(header(home), start, usage('inserted', 1234), ...activeRows));
    await checkTotals(6, 55234);
  } finally { source.close(); }
});
