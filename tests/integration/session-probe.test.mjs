import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { probeThread, summarize } from '../../scripts/diagnostics/probe-session-record.mjs';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const id = 'current-thread';
const row = (type, payload) => JSON.stringify({ type, payload });
const event = (type, fields) => row('event_msg', { type, ...fields });
const header = row('session_meta', { id, cwd: process.cwd(), creator_account_id: 'secret' });

function selectRevision(home, revision) {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, revision);
  } finally { db.close(); }
}

test('keeps current and cumulative usage distinct, returns only safe metrics', async () => {
  const result = await summarize([
    header, row('response_item', { output: 'secret' }),
    event('token_count', {
      info: {
        model_context_window: 8000,
        last_token_usage: { input_tokens: 200, cached_input_tokens: 50, total_tokens: 230, text: 'secret' },
        total_token_usage: { input_tokens: 10000, cached_input_tokens: 2700, total_tokens: 12200 },
      },
      rate_limits: { account: 'secret' },
    }),
    event('token_count', { thread_id: 'other', info: { model_context_window: 4096 } }),
    event('token_count', { info: null }),
  ], id);
  assert.equal(result.cwdMatches, true);
  assert.equal(result.windowTokens, 8000);
  assert.equal(result.last.total_tokens, 230);
  assert.equal(result.last.cachedPercent, 25);
  assert.equal(result.total.total_tokens, 12200);
  assert.equal(result.total.cachedPercent, 27);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('rejects missing or mismatched identity before trusting activity', async () => {
  await assert.rejects(() => summarize([], id), /MISSING_HEADER/);
  await assert.rejects(() => summarize([header], 'other'), /WRONG_THREAD/);
  await assert.rejects(() => summarize(['invalid secret'], id), /INVALID_HEADER/);
  await assert.rejects(() => probeThread('../other'), /INVALID_THREAD_ID/);
});

test('late usage from another turn and sparse snapshots cannot replace a current reading', async () => {
  const rows = [
    header, event('task_started', { turn_id: 'current', model_context_window: 1000 }),
    event('token_count', { info: { last_token_usage: { total_tokens: 540 } } }),
    event('token_count', { info: { total_token_usage: { total_tokens: 2700 }, last_token_usage: {} } }),
    event('token_count', { turn_id: 'old', info: {
      model_context_window: 5000, last_token_usage: { total_tokens: 50 }, total_token_usage: { total_tokens: 60 },
    } }),
  ];
  const ref = await summarize(rows, id);
  assert.equal(ref.windowTokens, 1000);
  assert.equal(ref.last.total_tokens, 540);
  assert.equal(ref.total.total_tokens, 2700);
  assert.equal((await summarize([...rows, row('compacted', {})], id)).last, null);
});

test('the diagnostic follows an indexed revision while the original rollout still exists', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'project');
  const reading = input_tokens => event('token_count', {
    info: { model_context_window: 1000, last_token_usage: { input_tokens } },
  }) + '\n';
  await appendFile(file, reading(580));
  assert.equal((await probeThread(threadA, home)).last.input_tokens, 580);

  const revision = file.replace('.jsonl', '_' + threadB + '.jsonl');
  await copyFile(file, revision);
  await appendFile(revision, reading(940));
  selectRevision(home, revision);
  assert.equal((await probeThread(threadA, home)).last.input_tokens, 940);
});

test('the diagnostic combines only the inherited prefix with the active rollout', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, '示例项目');
  const message = (id, tokens, ms) => event('item_completed', {
    item: { type: 'AgentMessage', id }, content_token_count: tokens, started_at_ms: 0, completed_at_ms: ms,
  });
  const usage = { input_tokens: 500, cached_input_tokens: 450, output_tokens: 40, total_tokens: 540 };
  const compacted = row('compacted', { window_id: 'old-window' });
  const completed = event('item_completed', { item: { type: 'ContextCompaction', id: 'new-item' } });
  await appendFile(file, [
    compacted, message('kept', 40, 1000),
    event('token_count', { info: { model_context_window: 1000, last_token_usage: usage, total_token_usage: usage } }),
    event('task_complete', { turn_id: 'first' }),
  ].join('\r\n') + '\r\n');
  const prefix = await readFile(file, 'utf8');
  const history_base = {
    thread_id: threadA, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: prefix.split('\n').length - 1,
  };
  await appendFile(file, message('removed', 5000, 5000) + '\n' + event('task_complete', { turn_id: 'removed' }) + '\n');

  const revision = file.replace('.jsonl', '_' + threadB + '.jsonl');
  const writeRevision = () => writeFile(revision, [
    row('session_meta', { id: threadA, cwd, history_base }),
    compacted, completed, completed,
    event('task_complete', { turn_id: 'first' }),
    message('active', 50, 100), event('task_complete', { turn_id: 'second' }),
  ].join('\n') + '\n');
  await writeRevision();
  selectRevision(home, revision);
  const ref = await probeThread(threadA, home);
  assert.equal(ref.finishedTurns, 2);
  assert.deepEqual(ref.compactionEvidence, { completedItemIds: 1, compactedRows: 1 });
  assert.equal(ref.compactions, 2);
  assert.equal(ref.timedAgentMessages, 2);
  assert.equal(ref.latestTimedMessageApproxTps, 40);
  assert.equal(ref.windowTokens, null);
  assert.equal(ref.last, null);
  assert.equal(ref.total, null);

  const active = { input_tokens: 800, cached_input_tokens: 400, output_tokens: 50, total_tokens: 850 };
  await appendFile(revision, event('token_count', {
    info: { model_context_window: 2000, last_token_usage: active, total_token_usage: active },
  }) + '\n');
  const updated = await probeThread(threadA, home);
  assert.equal(updated.windowTokens, 2000);
  assert.equal(updated.last.cachedPercent, 50);
  assert.equal(updated.total.total_tokens, 850);

  const check = fileURLToPath(new URL('../../scripts/diagnostics/check-session-metrics.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [check], {
    env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: threadA }, encoding: 'utf8',
  }));
  assert.equal(report.passed, true);
  assert.equal(report.trendPoints, 2);

  history_base.end_ordinal_exclusive++;
  await writeRevision();
  await assert.rejects(() => probeThread(threadA, home), /INCOMPLETE_HISTORY/);
  history_base.end_ordinal_exclusive--;
  history_base.thread_id = threadB; // A self-reference cannot be resolved.
  await writeRevision();
  await assert.rejects(() => probeThread(threadA, home), /INCOMPLETE_HISTORY/);
});

test('ignores missing durations, tool time and incomplete final records', async () => {
  const item = (type, end) => event('item_completed', {
    item: { type }, started_at_ms: 1000, completed_at_ms: end, content_token_count: 45,
  });
  const result = await summarize([
    header, item('AgentMessage', 2500), item('AgentMessage', 1000), item('AgentMessage', 1009),
    event('item_completed', { item: { type: 'AgentMessage' }, started_at_ms: 3000,
      completed_at_ms: 3500, content_token_count: 2500 }),
    item('CommandExecution', 90000), item('AgentMessage', null),
    event('task_complete', { duration_ms: 99999, time_to_first_token_ms: 1123 }),
    '{"type":"partial',
  ], id);
  assert.equal(result.latestCompletedTurnTtftMs, 1123);
  assert.equal(result.timedAgentMessages, 3);
  assert.equal(result.latestTimedMessageApproxTps, 30);
  assert.equal(result.malformedLines, 1);
});

test('the reference speed switches from the first estimate to same-model weighting', async () => {
  const message = (id, tokens, ms) => event('item_completed', {
    item: { type: 'AgentMessage', id }, content_token_count: tokens, started_at_ms: 0, completed_at_ms: ms,
  });
  const rows = [header, row('turn_context', { model: 'first' }), message('a', 10, 1000),
    row('turn_context', { model: 'second' }), message('b', 50, 10), message('b', 50, 10)];
  assert.equal((await summarize(rows, id)).latestTimedMessageApproxTps, 5000);
  rows.push(message('c', 10, 200));
  assert.equal((await summarize(rows, id)).latestTimedMessageApproxTps, 50);
});

test('separates overlapping compaction evidence and handles sparse statistics', async () => {
  const compact = event('item_completed', { item: { type: 'ContextCompaction', id: 'same' } });
  const result = await summarize([
    header, compact, compact, row('compacted', {}),
    event('token_count', { info: { last_token_usage: { input_tokens: 0 } } }),
  ], id);
  assert.deepEqual(result.compactionEvidence, { completedItemIds: 1, compactedRows: 1 });
  assert.equal(result.compactions, 1);
  assert.equal(result.windowTokens, null);
  assert.equal(result.last.cachedPercent, null);
  assert.equal(result.total, null);
  assert.equal(result.latestCompletedTurnTtftMs, null);
  assert.equal(result.latestTimedMessageApproxTps, null);
});
