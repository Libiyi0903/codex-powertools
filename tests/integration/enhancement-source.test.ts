import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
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

test('reader authorizes only the current scoped header and keeps task IDs off the ordinary frame', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'active.jsonl');
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA });
  t.after(() => reader.close());
  writeFileSync(rollout, jsonl(header(cwd), start, context, message('m1'), message('m2'), usage('a'), usage('a'),
    usage('guardian'), guardian, event('token_count', { info: { last_token_usage: usage('a').payload.usage } })));
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), false);
  reader.enableTaskEvidence(true);
  const view = await reader.read();
  assert.equal(typeof view, 'object');
  noPrivate(view);
  assert.equal(reader.taskProject(), undefined);
  assert.equal(reader.ownerMatches(salt, { binding: owner.binding }), false);
  assert.equal(reader.ownerMatches(salt, localOwner(salt, 'private-account', 'other-user')), false);
  assert.equal(reader.ownerMatches(salt, localOwner(salt, 'other-account', 'private-member')), false);
  assert.equal(reader.ownerMatches(salt, owner), true);
  assert.equal(reader.taskProject(), 'Sample');
  noPrivate(reader.turnBreakdown(turn));
  assert.equal(reader.latestTurnId(), turn);
  assert.deepEqual(reader.turnUsage(turn), { tokens: 20042, responses: 1 });
  assert.equal(reader.turnUsage('other'), undefined);
  const key = Buffer.alloc(32, 5);
  assert.equal(reader.waitPartition(salt, owner, key), createHmac('sha256', key)
    .update(JSON.stringify(['wait-v1', 'private-account', 'private-member'])).digest('hex'));
  assert.equal(reader.waitPartition(salt, owner, Buffer.alloc(0)), undefined);
  assert.equal(reader.waitPartition(salt, { ...owner, member: 'wrong' }, key), undefined);
  assert.equal(reader.taskProject(), undefined);
  assert.equal(reader.latestTurnId(), undefined);
});

test('ordinary cache totals and paired trend survive task toggles, repeated reads and zero hits', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'stream.jsonl');
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA });
  t.after(() => reader.close());
  const count = event('token_count', { info: { last_token_usage: usage('b', 0).payload.usage,
    total_token_usage: { input_tokens: 40000, cached_input_tokens: 18000, output_tokens: 84, total_tokens: 40084 } } });
  writeFileSync(rollout, jsonl(header(cwd), start, context, message('m1'), message('m2'), usage('a'),
    message('m3'), usage('b', 0), count));
  for (const tasks of [false, true, true, false, true]) {
    reader.enableTaskEvidence(tasks);
    const view = await reader.readBurst(() => true);
    assert.ok(typeof view === 'object');
    assert.deepEqual(view.total, { input:40000, cached:18000, output:84, total:40084 });
    assert.equal(view.last?.cached, 0);
    assert.deepEqual(view.trend.map(p => p.cache), [90, 90, 0]);
    assert.equal(reader.ownerMatches(salt, owner), tasks);
    assert.deepEqual(reader.turnUsage(turn), tasks ? { tokens:40084, responses:2 } : undefined);
    noPrivate(view);
  }
  writeFileSync(rollout, jsonl(header(cwd), start, usage('new', 0)));
  await reader.read();
  assert.ok(reader.ownerMatches(salt, owner));
  assert.deepEqual(reader.turnUsage(turn), { tokens: 20042, responses: 1 });
  appendFileSync(rollout, jsonl(header(cwd, { creator_user_id: 'another-member' })));
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), false);
  assert.equal(reader.turnUsage(turn), undefined);
});

test('uncertain current entries invalidate task totals and mirrored compactions count once', async t => {
  const cwd = await tempdir(t), rollout = join(cwd, 'stream.jsonl');
  const reader = new MetricsReader({ cwd, rollout, label: 'Sample', threadId: threadA });
  t.after(() => reader.close());
  reader.enableTaskEvidence(true);
  writeFileSync(rollout, jsonl(header(cwd), start, usage('a'), usage('compress'),
    { ...compact, payload: { compaction_response_id: 'private-response-compress', latest_token_usage_record: usage('a') } },
    event('item_completed', { item: { type: 'ContextCompaction', id: 'compact' } }), usage('b', 0),
    usage('invalid', 20001), usage('c'), usage('clash', 10000), usage('clash', 10001), usage('d', 0)));
  const view = await reader.read();
  assert.ok(typeof view === 'object');
  assert.equal(view.compactions, 1);
  assert.ok(reader.ownerMatches(salt, owner));
  assert.equal(reader.turnUsage(turn), undefined);
  writeFileSync(rollout, jsonl(header(cwd, { account_scoped: false }), usage('x')));
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), false);
});

test('task usage excludes retained ancestors, abandoned entries and partial tails', async t => {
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
  reader.enableTaskEvidence(true);
  await reader.readBurst(() => true);
  assert.ok(reader.ownerMatches(salt, owner));
  assert.equal(reader.latestTurnId(), active.turn_id);
  assert.equal(reader.turnUsage(turn), undefined);
  assert.deepEqual(reader.turnUsage(active.turn_id), { tokens: 20042, responses: 1 });
  const row = jsonl(usage('append', 500, active));
  appendFileSync(rollout, row.slice(0, -1));
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), false);
  assert.equal(reader.turnUsage(active.turn_id), undefined);
  appendFileSync(rollout, '\n');
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), true);
  assert.deepEqual(reader.turnUsage(active.turn_id), { tokens: 40084, responses: 2 });
  appendFileSync(rollout, jsonl(usage('append', 1000, active)));
  await reader.read();
  assert.equal(reader.ownerMatches(salt, owner), true);
  assert.equal(reader.turnUsage(active.turn_id), undefined);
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
