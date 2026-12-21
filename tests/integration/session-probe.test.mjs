import assert from 'node:assert/strict';
import test from 'node:test';
import { probeThread, summarize } from '../../scripts/diagnostics/probe-session-record.mjs';

const id = 'current-thread';
const row = (type, payload) => JSON.stringify({ type, payload });
const event = (type, fields) => row('event_msg', { type, ...fields });
const header = row('session_meta', { id, cwd: process.cwd(), creator_account_id: 'secret' });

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

test('ignores missing durations, tool time and incomplete final records', async () => {
  const item = (type, end) => event('item_completed', {
    item: { type }, started_at_ms: 1000, completed_at_ms: end, content_token_count: 45,
  });
  const result = await summarize([
    header, item('AgentMessage', 2500), item('AgentMessage', 1000),
    item('CommandExecution', 90000), item('AgentMessage', null),
    event('task_complete', { duration_ms: 99999, time_to_first_token_ms: 1123 }),
    '{"type":"partial',
  ], id);
  assert.equal(result.latestCompletedTurnTtftMs, 1123);
  assert.equal(result.timedAgentMessages, 1);
  assert.equal(result.latestTimedMessageApproxTps, 30);
  assert.equal(result.malformedLines, 1);
});

test('separates overlapping compaction evidence and handles sparse statistics', async () => {
  const compact = event('item_completed', { item: { type: 'ContextCompaction', id: 'same' } });
  const result = await summarize([
    header, compact, compact, row('compacted', {}),
    event('token_count', { info: { last_token_usage: { input_tokens: 0 } } }),
  ], id);
  assert.deepEqual(result.compactionEvidence, { completedItemIds: 1, compactedRows: 1 });
  assert.equal(result.windowTokens, null);
  assert.equal(result.last.cachedPercent, null);
  assert.equal(result.total, null);
  assert.equal(result.latestCompletedTurnTtftMs, null);
  assert.equal(result.latestTimedMessageApproxTps, null);
});
