import assert from 'node:assert/strict';
import { appendFile, rename, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { MetricAccumulator } from '../src/metrics.ts';
import { MetricsReader } from '../src/metrics-reader.ts';
import { makeSession, tempdir, threadA, threadB } from './fixtures.ts';

const event = (type: string, data = {}) => ({ type: 'event_msg', payload: { type, ...data } });
const item = (type: string, id: string, data = {}) => event('item_completed', { item: { type, id }, ...data });
const content = (type: string, data: object) => ({ type: 'response_item', payload: { type, ...data } });
const count = (input: number, cached: number, output: number) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
});
const live = count(80, 60, 10);
const cumulative = count(800, 200, 100);
const sample = (last = live, window = 200) => event('token_count', {
  info: { last_token_usage: last, total_token_usage: cumulative, model_context_window: window },
  rate_limits: { name: 'never-forward' },
});
const line = (data: unknown) => JSON.stringify(data) + '\n';
const start = event('task_started', { model_context_window: 200, turn_id: 't' });
const msg = (id: string, n: number, start: number, duration: number) => item('AgentMessage', id, {
  turn_id: 't', content_token_count: n, started_at_ms: start, completed_at_ms: start + duration,
});

test('the window follows the last sample, never cumulative totals, tools or a mirrored record', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(content('message', { role: 'user', content: [{ type: 'input_text', text: '12345678' }] }));
  stats.add(content('additional_tools', { tools: [{ name: 'never-forward' }] }));
  stats.add(content('function_call', { arguments: '123456789' }));
  stats.add({ type: 'token_usage_record', payload: {
    thread_id: threadA, response_id: 'first', model: 'test-model',
    usage: live, thread_token_usage: cumulative, turn_token_usage: count(7, 0, 0),
  } });
  const first = stats.snapshot();
  assert.equal(first.used, 90);
  assert.equal(first.model, 'test-model');
  assert.deepEqual(first.last, { input: 80, cached: 60, output: 10, total: 90 });
  assert.deepEqual(first.total, { input: 800, cached: 200, output: 100, total: 900 });
  assert.equal(first.breakdown?.dialogue, 2);
  assert.equal(first.breakdown?.calls, 2);
  assert.ok(first.breakdown!.instructions > 0);
  stats.add(content('custom_tool_call_output', { output: 'never-forward'.repeat(100) }));
  stats.add(sample());
  stats.add(event('token_count', { info: null }));
  stats.add({ type: 'token_usage_record', payload: { thread_id: threadB, usage: count(11, 2, 0) } });
  assert.deepEqual(stats.snapshot(), first);
  stats.add(sample(count(200, 100, 50)));
  const next = stats.snapshot();
  assert.equal(next.used, 200);
  assert.ok(next.breakdown!.results > 0);
  assert.equal(Object.values(next.breakdown!).reduce((a, b) => a + b), 200);
  assert.doesNotMatch(JSON.stringify(next), /never-forward|12345678|rate_limits/);
});

test('the desktop counter stays authoritative across a compaction and a delayed tool result', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(sample());
  stats.add({ type: 'compacted', payload: { window_id: 'post' } });
  stats.add(sample(count(14, 10, 1)));
  stats.add(content('message', { role: 'user', content: '12345678' }));
  stats.add(msg('new', 40, 1000, 2000));
  stats.add({ type: 'token_usage_record', payload: {
    usage: live, thread_token_usage: count(980, 300, 300), response_id: 'next',
  } });
  assert.equal(stats.snapshot().total?.total, 900);
  assert.equal(stats.snapshot().used, 15);
  stats.add(content('function_call_output', { output: 'after'.repeat(100) }));
  stats.add(sample());
  const after = stats.snapshot();
  assert.equal(after.total?.total, 900);
  assert.equal(after.used, 90);
  assert.equal(after.breakdown?.results, 0);
  assert.equal(after.breakdown?.dialogue, 2);
  assert.equal(after.trend[0]?.cache, 75);
});

test('non-text parts are excluded, unsupported fields stay unknown and true zero stays zero', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(null);
  stats.add({ type: 'turn_context', payload: { model: '<script>' } });
  stats.add(content('message', { role: 'user', content: [{ type: 'input_image', text: '123456789' }] }));
  stats.add(content('reasoning', { output: '123456789' }));
  stats.add(sample(count(0, 0, 0)));
  assert.equal(stats.snapshot().model, null);
  assert.equal(stats.snapshot().used, 0);
  assert.equal(stats.snapshot().breakdown, null);
  stats.add(content('function_call_output', { output: [{ type: 'input_text', text: 'abcdefghi' }] }));
  stats.add(sample(count(1, 5, 8)));
  assert.equal(stats.snapshot().last?.cached, null);
  assert.deepEqual(stats.snapshot().breakdown, { dialogue: 0, calls: 0, instructions: 0, skills: 0, results: 2, unknown: 7 });
  const empty = new MetricAccumulator(threadA);
  empty.add(sample(live, 0));
  assert.equal(empty.snapshot().used, null);
  assert.equal(empty.snapshot().mean, null);
});

test('skill and environment envelopes are distinguished from ordinary dialogue and examples', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(content('message', { role: 'developer', content: '<skills_instructions>abc</skills_instructions>' }));
  stats.add(content('message', { role: 'user', content: [
    { type: 'input_text', text: '<skill>abc</skill>' },
    { type: 'input_text', text: '<environment_context>abc</environment_context>' },
    { type: 'input_text', text: 'Talk about <skill>abc</skill>' },
  ] }));
  stats.add(content('message', { role: 'assistant', content: '<skill>example</skill>' }));
  stats.add(sample());
  const result = stats.snapshot().breakdown!;
  assert.equal(result.skills, Math.floor(('<skills_instructions>abc</skills_instructions>' + '<skill>abc</skill>').length / 4));
  assert.equal(result.instructions, Math.floor('<environment_context>abc</environment_context>'.length / 4));
  assert.equal(result.dialogue, Math.floor('Talk about <skill>abc</skill><skill>example</skill>'.length / 4));
});

test('a history plus completed compaction counts once and retains a fresh post-compaction usage', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(content('function_call_output', { output: 'x'.repeat(800) }));
  stats.add(sample());
  const replacement = { type: 'compacted', payload: {
    window_id: 'one', replacement_history: [{ type: 'message', role: 'developer', content: 'abcdefgh' }],
  } };
  stats.add(replacement);
  assert.equal(stats.snapshot().used, null);
  assert.equal(stats.snapshot().total?.total, 900);
  stats.add(sample(count(9, 5, 1)));
  stats.add(item('ContextCompaction', 'one'));
  stats.add(item('ContextCompaction', 'one'));
  stats.add(replacement);
  const out = stats.snapshot();
  assert.equal(out.compactions, 1);
  assert.equal(out.used, 10);
  assert.equal(out.breakdown?.results, 0);
  assert.equal(out.breakdown?.instructions, 2);
  stats.add(item('ContextCompaction', 'two'));
  assert.equal(stats.snapshot().compactions, 2);
  assert.equal(stats.snapshot().used, null);
});

test('speed is duration-weighted on the same message, independent of pauses, tools and missing samples', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(item('UserMessage', 'u', { completed_at_ms: 1000 }));
  stats.add(msg('one', 80, 1500, 2000));
  stats.add(msg('one', 80, 1500, 2000));
  stats.add(sample());
  stats.add(item('CommandExecution', 'tool', { started_at_ms: 3500, completed_at_ms: 20000 }));
  stats.add(sample(count(90, 80, 2)));
  stats.add(msg('two', 10, 21000, 1000));
  stats.add(sample(count(0, 0, 10)));
  stats.add(msg('bad', 1, 22000, 0));
  stats.add(sample(count(20, 0, 1)));
  assert.equal(stats.snapshot().firstTextMs, null);
  const done = event('task_complete', { turn_id: 't', time_to_first_token_ms: 123, duration_ms: 22000 });
  stats.add(done);
  stats.add(done);
  const out = stats.snapshot();
  assert.equal(out.turns, 1);
  assert.equal(out.speed, 10);
  assert.equal(out.peak, 40);
  assert.equal(out.mean, 30);
  assert.equal(out.firstTextMs, 500);
  assert.equal(out.firstTokenMs, 123);
  assert.deepEqual(out.trend, [{ speed: 40, cache: 75 }, { speed: 10, cache: null }, { speed: null, cache: 0 }]);
  stats.add(event('task_started', { turn_id: 'later' }));
  stats.add(item('UserMessage', 'u2', { completed_at_ms: 9000 }));
  stats.add(item('AgentMessage', 'late', { started_at_ms: 10000 }));
  stats.add(event('turn_aborted'));
  assert.equal(stats.snapshot().firstTextMs, 500);
  assert.equal(stats.snapshot().turns, 1);
  for (let i = 0; i < 100; i++) stats.add(item('AgentMessage', 'm' + i));
  assert.equal(stats.snapshot().trend.length, 16);
});

test('incremental reader tolerates a split UTF-8 record, truncation, replacement and removal', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'Alpha');
  const reader = new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  const first = await reader.read();
  assert.ok(typeof first !== 'string');
  assert.equal(first.used, null);
  const bytes = Buffer.from(line({ note: '中文', ...sample() }));
  const cut = bytes.indexOf(Buffer.from('中文')) + 1;
  await appendFile(file, bytes.subarray(0, cut));
  assert.deepEqual(await reader.read(), first);
  await appendFile(file, bytes.subarray(cut));
  const next = await reader.read();
  assert.ok(typeof next !== 'string');
  assert.equal(next.used, 90);
  assert.equal(next.partial, false);
  assert.equal(await reader.read(), next);
  await writeFile(file, line({ type: 'session_meta', payload: { id: threadA, cwd } }) + line(sample(count(2, 1, 1))));
  const rewritten = await reader.read();
  assert.ok(typeof rewritten !== 'string');
  assert.equal(rewritten.used, 3);
  await appendFile(file, line({ type: 'session_meta', payload: { id: threadB, cwd } }) + line(sample()));
  assert.equal(await reader.read(), 'unavailable');
  await rename(file, file + '.old');
  assert.equal(await reader.read(), 'unavailable');
  await writeFile(file, line({ type: 'session_meta', payload: { id: threadB, cwd } }) + line(sample()));
  assert.equal(await reader.read(), 'unavailable');
});

test('oversized records are drained with bounded reads and flagged, no stale history during catch-up', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'Alpha');
  const reader = new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  await appendFile(file, line(sample()) + 'bad\n' + 'x'.repeat(5 * 1024 * 1024) + '\n' + line(sample(count(1, 0, 4))));
  assert.equal(await reader.read(), 'loading');
  const out = await reader.read();
  assert.ok(typeof out !== 'string');
  assert.equal(out.used, 5);
  assert.equal(out.partial, true);
});

test('a burst reaches the last usage across multiple batches and resumes incremental reads', async t => {
  const { file, cwd } = await makeSession(await tempdir(t), threadA, 'Alpha');
  const reader = new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  const row = line(content('function_call_output', { output: 'x'.repeat(256 * 1024) }));
  await appendFile(file, line(sample()) + row.repeat(32) + line(sample(count(10, 0, 5))));
  t.mock.method(performance, 'now', () => 0);
  const out = await reader.readBurst(() => true);
  assert.ok(typeof out !== 'string');
  assert.equal(out.used, 15);
  assert.equal(out.partial, false);
  assert.equal(await reader.isCurrent(), true);
  await appendFile(file, line(sample()));
  const next = await reader.readBurst(() => true);
  assert.ok(typeof next !== 'string');
  assert.equal(next.used, 90);
});

test('a burst stops before reading a cancelled session and discards a late result', async t => {
  const { file, cwd } = await makeSession(await tempdir(t), threadA, 'Alpha');
  const reader = new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  const read = t.mock.method(reader, 'read');
  assert.equal(await reader.readBurst(() => false), 'loading');
  assert.equal(read.mock.callCount(), 0);
  assert.equal(await reader.readBurst(() => read.mock.callCount() === 0), 'loading');
  assert.equal(read.mock.callCount(), 1);
});

test('a burst yields at its time budget and does not spin on a stalled batch', async t => {
  const { file, cwd } = await makeSession(await tempdir(t), threadA, 'Alpha');
  const reader = new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  await appendFile(file, 'x'.repeat(5 * 1024 * 1024) + '\n' + line(sample()));
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const read = reader.read.bind(reader);
  const slow = t.mock.method(reader, 'read', () => { now += 100; return read(); });
  assert.equal(await reader.readBurst(() => true), 'loading');
  assert.equal(slow.mock.callCount(), 1);
  slow.mock.restore();
  const stalled = t.mock.method(reader, 'read', async () => 'loading' as const);
  assert.equal(await reader.readBurst(() => true), 'loading');
  assert.equal(stalled.mock.callCount(), 1);
  stalled.mock.restore();
  const out = await reader.readBurst(() => true);
  assert.ok(typeof out !== 'string');
  assert.equal(out.used, 90);
});
