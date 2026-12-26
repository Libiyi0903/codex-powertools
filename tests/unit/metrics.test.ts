import assert from 'node:assert/strict';
import { appendFile, rename, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const event = (type: string, data = {}) => ({ type: 'event_msg', payload: { type, ...data } });
const item = (type: string, id: string, data = {}) => event('item_completed', { item: { type, id }, ...data });
const content = (type: string, data: object) => ({ type: 'response_item', payload: { type, ...data } });
const count = (input: number, cached: number, output: number) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
});
const live = count(80, 60, 10);
const cumulative = count(800, 200, 100);
const sample = (last = live, window = 200, total = cumulative) => event('token_count', {
  info: { last_token_usage: last, total_token_usage: total, model_context_window: window },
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
  assert.equal(first.breakdown?.messages, 2);
  assert.ok(first.breakdown!.tools > 0);
  stats.add(content('custom_tool_call_output', { output: 'never-forward'.repeat(100) }));
  stats.add(sample());
  stats.add(event('token_count', { info: null }));
  stats.add({ type: 'token_usage_record', payload: { thread_id: threadB, usage: count(11, 2, 0) } });
  assert.deepEqual(stats.snapshot(), first);
  stats.add(sample(count(200, 100, 50)));
  const next = stats.snapshot();
  assert.equal(next.used, 200);
  assert.ok(next.breakdown!.messages > first.breakdown!.messages);
  assert.equal(Object.values(next.breakdown!).reduce((a, b) => a + b), 200);
  assert.doesNotMatch(JSON.stringify(next), /never-forward|12345678|rate_limits/);
});

test('context follows the desktop last total, while categories and cache stay input-only', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(content('message', { role: 'user', content: 'x'.repeat(5000) }));
  stats.add(sample(count(920, 800, 23), 1000));
  const view = stats.snapshot();
  assert.equal(view.used, 943);
  assert.equal(view.breakdown?.messages, 920);
  assert.equal(view.last?.cached, 800);
  stats.add(event('token_count', { info: { last_token_usage: { input_tokens: 80, output_tokens: 10 } } }));
  assert.equal(stats.snapshot().used, null);
  assert.equal(stats.snapshot().breakdown, null);
  stats.add(sample({ ...live, total_tokens: 70 }));
  assert.equal(stats.snapshot().used, 70);
  assert.equal(stats.snapshot().breakdown?.messages, 70);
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
  assert.equal(after.breakdown?.messages, 2);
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
  const parts = stats.snapshot().breakdown!;
  assert.equal(parts.messages, 1);
  assert.equal(Object.values(parts).reduce((a, b) => a + b), 1);
  stats.add(sample(count(250, 0, 1)));
  assert.equal(stats.snapshot().used, 200);
  assert.equal(stats.snapshot().breakdown?.unknown, 198);
  stats.add(event('token_count', { info: { last_token_usage: { total_tokens: 123 } } }));
  assert.equal(stats.snapshot().used, 123);
  assert.equal(stats.snapshot().breakdown, null);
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
  assert.equal(result.skills, Math.floor('<skills_instructions>abc</skills_instructions><skill>abc</skill>'.length / 4));
  assert.equal(result.prompt, Math.floor('<environment_context>abc</environment_context>'.length / 4));
  assert.equal(result.messages, Math.floor('Talk about <skill>abc</skill>'.length / 4));
  stats.add(sample(count(100, 60, 10)));
  assert.equal(stats.snapshot().breakdown!.messages, Math.floor('Talk about <skill>abc</skill><skill>example</skill>'.length / 4));
});

test('only nine top-level counts leave the parser, with rounding after aggregation', () => {
  const stats = new MetricAccumulator(threadA);
  const bytes = (text: string) => Math.floor(Buffer.byteLength(text) / 4);
  const core = { type: 'namespace', name: 'functions', tools: [{ name: 'never-forward-core' }] };
  const mcp = { type: 'namespace', name: 'mcp__never-forward', tools: [{ name: 'lookup' }] };
  const agent = { type: 'namespace', name: 'collaboration', tools: [{ name: 'spawn_agent' }] };
  const root = '- `r2` = `C:\\Users\\test\\.codex\\plugins\\cache\\example`\n';
  const local = '- local: (file: r0/never-forward/SKILL.md)\n';
  const plugin = '- 提示: (file: r2/hidden/SKILL.md)\n' +
    '- bundled: (file: /home/test/.codex/plugins/cache/never-forward/SKILL.md)\n';
  const guide = '<skills_instructions>\n' + root;
  const tools = '- mcp__never-forward: service\n';
  const agents = '<multi_agent_role>相关约定</multi_agent_role>';
  const rules = '# AGENTS.md instructions for test\n<INSTRUCTIONS>never-forward</INSTRUCTIONS>\n';
  const user = 'Plain mcp__example and <multi_agent_role>text</multi_agent_role>';
  stats.add({ type: 'session_meta', payload: { base_instructions: { text: '12345678' } } });
  stats.add(content('additional_tools', { tools: [core, agent, mcp, null, 1] }));
  stats.add(content('message', { role: 'developer', content: [
    { type: 'input_text', text: guide + local + plugin + '</skills_instructions>' },
    { type: 'input_text', text: '<tools>\n' + tools + '</tools>' },
    { type: 'input_text', text: agents },
    { type: 'input_text', text: 'abcd' },
  ] }));
  stats.add(content('message', { role: 'user', content: rules }));
  stats.add(content('message', { role: 'user', content: user }));
  stats.add(content('agent_message', { content: [
    { type: 'input_text', text: 'never-forward' },
    { type: 'encrypted_content', text: 'never-forward' },
  ] }));
  stats.add(sample(count(1000, 900, 250), 2000));
  const snapshot = stats.snapshot();
  const known = {
    messages: bytes(user), prompt: 3, tools: bytes(JSON.stringify(core) + '<tools>\n</tools>'),
    agents: bytes(JSON.stringify(agent) + agents + 'never-forward'),
    skills: bytes(guide + local + '</skills_instructions>'), plugins: bytes(plugin),
    mcp: bytes(JSON.stringify(mcp) + tools), rules: bytes(rules),
  };
  assert.equal(snapshot.used, 1250);
  assert.deepEqual(snapshot.breakdown, { ...known, unknown: 1000 - Object.values(known).reduce((a, b) => a + b) });
  assert.doesNotMatch(JSON.stringify(snapshot), /never-forward|相关约定|spawn_agent|SKILL.md/);
});

test('output generated before a usage record, its tools and their results enter only the next request', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(content('message', { role: 'user', content: 'abcd' }));
  stats.add(content('message', { role: 'assistant', content: 'abcdefgh' }));
  stats.add(content('custom_tool_call', { input: 'x'.repeat(12) }));
  const record = { type: 'token_usage_record', payload: { response_id: 'one', usage: live } };
  stats.add(record);
  stats.add(content('custom_tool_call_output', { output: 'x'.repeat(16) }));
  stats.add(record);
  stats.add(sample());
  const first = stats.snapshot().breakdown!;
  assert.equal(first.messages, 1);
  assert.equal(first.unknown, 79);
  stats.add(content('message', { role: 'assistant', content: 'z'.repeat(400) }));
  stats.add(sample(count(100, 90, 100)));
  const second = stats.snapshot().breakdown!;
  assert.equal(second.messages, 10);
  assert.equal(second.unknown, 90);
  stats.add(sample(count(110, 90, 0)));
  assert.equal(stats.snapshot().breakdown!.messages, 110);
});

test('an image-only prompt remains unclassified and a compressed history replaces earlier estimates', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(content('message', { role: 'user', content: [{ type: 'input_image', text: 'x'.repeat(1000) }] }));
  stats.add(sample());
  assert.equal(stats.snapshot().breakdown!.unknown, 80);
  stats.add(content('message', { role: 'assistant', content: 'x'.repeat(200) }));
  stats.add({ type: 'compacted', payload: { window_id: 'fresh', replacement_history: [
    { type: 'message', role: 'assistant', content: 'abcd' },
    { type: 'function_call', arguments: '12345678' },
    { type: 'function_call_output', output: '123456789012' },
  ] } });
  stats.add(sample(count(100, 90, 5)));
  const parts = stats.snapshot().breakdown!;
  assert.equal(parts.messages, 6);
  assert.equal(parts.unknown, 94);
});

test('a history plus completed compaction counts once and retains a fresh post-compaction usage', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add({ type: 'session_meta', payload: { base_instructions: '12345678' } });
  stats.add(content('message', { role: 'developer', content: 'x'.repeat(64) }));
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
  assert.equal(out.breakdown?.messages, 0);
  assert.equal(out.breakdown?.prompt, 4);
  stats.add(item('ContextCompaction', 'two'));
  assert.equal(stats.snapshot().compactions, 2);
  assert.equal(stats.snapshot().used, null);
});

test('compaction evidence is paired within one revision only', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add({ type: 'compacted', payload: { window_id: 'kept' } });
  stats.beginRevision();
  stats.add(sample());
  stats.add(item('ContextCompaction', 'new'));
  assert.equal(stats.snapshot().compactions, 2);
  assert.equal(stats.snapshot().used, null);
  stats.add(sample());
  stats.add(item('ContextCompaction', 'new'));
  assert.equal(stats.snapshot().compactions, 2);
  assert.equal(stats.snapshot().used, 90);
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
  assert.equal(out.speed, 40);
  assert.equal(out.peak, 40);
  assert.equal(out.mean, 30);
  assert.deepEqual([out.speedTokens, out.speedSamples, out.speedDurationMs], [90, 2, 3000]);
  assert.equal(out.firstTextMs, 500);
  assert.equal(out.firstTokenMs, 123);
  assert.equal(out.replyMs, 3000);
  assert.equal(out.commandMs, 16500);
  assert.equal(out.responses, null);
  assert.equal(out.steps, 5);
  assert.equal(out.recentMean, 30);
  assert.deepEqual(out.trend, [
    { speed: null, cache: 75, output: 80, durationMs: 2000, turnFirstTokenMs: 123 },
    { speed: 40, cache: null, output: 10, durationMs: 1000, turnFirstTokenMs: 123 },
  ]);
  stats.add(event('task_started', { turn_id: 'later' }));
  stats.add(item('UserMessage', 'u2', { completed_at_ms: 9000 }));
  stats.add(item('AgentMessage', 'late', { started_at_ms: 10000 }));
  stats.add(event('turn_aborted'));
  assert.equal(stats.snapshot().firstTextMs, 500);
  assert.equal(stats.snapshot().turns, 1);
  for (let i = 0; i < 100; i++) stats.add(item('AgentMessage', 'm' + i));
  assert.deepEqual(stats.snapshot().trend, out.trend);
});

test('the first completed fragment has an estimate immediately, including after a reload', async t => {
  const { file, cwd } = await makeSession(await tempdir(t), threadA, 'Alpha');
  const reader = () => new MetricsReader({ threadId: threadA, cwd, label: 'Alpha', rollout: file });
  const current = reader();
  await appendFile(file, line(start) + line(msg('first', 90, 1000, 2000)));
  const initial = await current.read();
  assert.ok(typeof initial !== 'string');
  assert.equal(initial.speed, 45);
  assert.equal(initial.peak, 45);
  assert.equal(initial.mean, 45);
  assert.equal(initial.recentMean, 45);
  assert.equal(initial.trend[0]?.speed, 45);
  await appendFile(file, line(sample()) + line(event('task_complete', { turn_id: 't', time_to_first_token_ms: 1385 })));
  const completed = await current.read();
  assert.ok(typeof completed !== 'string');
  assert.equal(completed.speed, 45);
  assert.equal(completed.trend[0]?.cache, 75);
  assert.equal(completed.trend[0]?.turnFirstTokenMs, 1385);
  assert.deepEqual(await reader().read(), completed);
});

test('a provisional first estimate cannot seed a permanent 5000 tok/s peak or chart spike', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(item('UserMessage', 'u', { completed_at_ms: 500 }));
  stats.add(msg('burst', 50, 1000, 10));
  const first = stats.snapshot();
  assert.equal(first.speed, 5000);
  assert.equal(first.replyMs, 10);
  assert.deepEqual(first.trend, [
    { speed: 5000, output: 50, durationMs: 10, cache: null, turnFirstTokenMs: null },
  ]);

  stats.add(msg('normal', 100, 2000, 2000));
  assert.equal(stats.snapshot().peak, 50);
  assert.equal(stats.snapshot().speed, 50);
  stats.add(sample());
  stats.add(msg('batched', 247, 2500, 16));
  stats.add(msg('batched', 247, 2500, 16));
  stats.add(msg('short', 12, 3000, 299));
  stats.add(msg('large', 2500, 3500, 500));
  stats.add(sample(count(90, 9, 2500)));
  stats.add(event('task_complete', { turn_id: 't', time_to_first_token_ms: 450 }));
  const m = stats.snapshot();
  assert.equal(m.speed, 50);
  assert.equal(m.mean, 2909 * 1000 / 2825);
  assert.equal(m.peak, 50);
  assert.equal(m.recentMean, 2909 * 1000 / 2825);
  assert.equal(m.replyMs, 2825);
  assert.equal(m.steps, 6);
  assert.equal(m.firstTextMs, 500);
  assert.equal(m.last?.output, 2500);
  assert.equal(m.total?.total, 900);
  assert.deepEqual(m.trend.map(p => p.speed), [null, 50, 50, 50, 50]);
  assert.deepEqual(m.trend.map(p => p.cache), [75, 75, 10, 10, 10]);
  assert.ok(m.trend.every(p => p.turnFirstTokenMs === 450));
});

test('short samples and high rates participate without cutoffs, even when they are the median', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(msg('a', 5, 0, 100));
  assert.equal(stats.snapshot().speed, 50);
  stats.add(msg('b', 300, 100, 200));
  assert.equal(stats.snapshot().speed, 1500);
  assert.equal(stats.snapshot().replyMs, 300);
  stats.add(msg('c', 5, 300, 100));
  assert.equal(stats.snapshot().speed, 50); // Exact tie takes the lower observed speed.
  assert.equal(stats.snapshot().peak, 1500);
});

test('five-fragment speed reacts to sustained changes while the session and chart keep their own windows', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  for (let i = 0; i < 20; i++) stats.add(msg('slow' + i, 40, i * 1000, 1000));
  for (let i = 0; i < 8; i++) {
    stats.add(msg('fast' + i, 80, (20 + i) * 1000, 1000));
    assert.equal(stats.snapshot().speed, i < 2 ? 40 : 80);
  }
  const m = stats.snapshot();
  assert.equal(m.mean, (20 * 40 + 8 * 80) / 28);
  assert.equal(m.recentMean, (6 * 40 + 8 * 80) / 14);
  assert.equal(m.peak, 80);
  assert.equal(m.trend.length, 14);
  assert.deepEqual(m.trend.map(p => p.speed), [...Array(8).fill(40), ...Array(6).fill(80)]);
});

test('speed windows follow the recorded model, including late usage and switching back', () => {
  const stats = new MetricAccumulator(threadA);
  const model = (model: string) => stats.add({ type: 'turn_context', payload: { model } });
  stats.add(start);
  model('first');
  stats.add(msg('a', 50, 0, 1000));
  stats.add(msg('b', 50, 1000, 1000));
  stats.add(sample());
  stats.add(msg('c', 100, 2000, 1000));
  stats.add({ type: 'token_usage_record', payload: { model: 'second', usage: live } });
  const next = stats.snapshot();
  assert.equal(next.speed, 100);
  assert.equal(next.peak, 100);
  assert.equal(next.trend.length, 1);
  stats.add(msg('d', 100, 3000, 1000));
  assert.equal(stats.snapshot().speed, 100);
  model('first');
  assert.equal(stats.snapshot().mean, 50);
  assert.equal(stats.snapshot().peak, 50);
  assert.equal(stats.snapshot().trend.length, 2);
  assert.equal(stats.snapshot().replyMs, 4000);
  assert.equal(stats.snapshot().speedDurationMs, 2000);
  assert.equal(stats.snapshot().speedTokens, 100);
});

test('the recent window keeps 14 timed fragments and weights by duration independently of session totals', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(msg('old', 1000, 0, 1000));
  for (let i = 1; i <= 13; i++) stats.add(msg('m' + i, 20, i * 1000, 1000));
  stats.add(msg('recent', 10, 14000, 2000));
  stats.add(msg('untimed', 999, 16000, 0));
  stats.add(msg('empty', 0, 16000, 4000));
  const m = stats.snapshot();
  assert.equal(m.trend.length, 14);
  assert.equal(m.recentMean, 270 / 15);
  assert.equal(m.mean, 1270 / 16);
  assert.equal(m.speed, 20);
  assert.equal(m.peak, 20);
  assert.equal(m.firstTokenSamples, 0);
  assert.equal(m.meanFirstTokenMs, null);
  assert.equal(m.commandMs, null);
  assert.equal(m.responses, null);
  assert.equal(m.trend[0]?.cache, null);
});

test('response, completed item and tool identities are distinct and stay private across a long session', () => {
  const stats = new MetricAccumulator(threadA);
  const record = { type: 'token_usage_record', payload: { response_id: 'private-id', model: 'recorded', usage: live } };
  stats.add(start);
  stats.add({ type: 'turn_context', payload: { model: 'configured' } });
  assert.equal(stats.snapshot().modelSource, 'context');
  stats.add(record);
  stats.add(sample());
  const call = content('function_call', { call_id: 'private-id', arguments: 'sensitive' });
  stats.add(call);
  stats.add(content('function_call_output', { call_id: 'private-id', output: 'sensitive' }));
  stats.add(content('custom_tool_call', { call_id: 'second', input: 'sensitive' }));
  stats.add(content('custom_tool_call_output', { call_id: 'second', output: 'private' }));
  stats.add({ type: 'compacted', payload: { replacement_history: [call.payload] } });
  stats.add(item('CommandExecution', 'private-id', { duration_ms: 1234 }));
  for (let i = 0; i < 380; i++) stats.add(msg('segment' + i, 30, 1000, 1000));
  stats.add(call);
  stats.add(record);
  stats.add(msg('segment0', 3333, 0, 1000));
  stats.add({ type: 'token_usage_record', payload: { thread_id: threadB, response_id: 'foreign', model: 'other' } });
  const m = stats.snapshot();
  assert.equal(m.model, 'recorded');
  assert.equal(m.modelSource, 'usage');
  assert.equal(m.responses, 1);
  assert.equal(m.steps, 381);
  assert.equal(m.toolCalls, 2);
  assert.equal(m.commandMs, null);
  assert.equal(m.speed, 30);
  assert.doesNotMatch(JSON.stringify(m), /private|sensitive|foreign|segment|second/);
  stats.add(content('function_call', { arguments: 'missing id' }));
  assert.equal(stats.snapshot().toolCalls, null);
});

test('command time is the union of measured intervals, even when nested, bridged or reported out of order', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  const command = (id: string, a: number, b: number) => item('CommandExecution', id,
    { turn_id: 't', started_at_ms: a, completed_at_ms: b });
  stats.add(command('backwards', 5, 4));
  stats.add(command('invalid', -1, 800));
  stats.add(item('CommandExecution', 'missing', { started_at_ms: 50, duration_ms: 1000 }));
  assert.equal(stats.snapshot().commandMs, null);
  stats.add(command('zero', 80, 80));
  assert.equal(stats.snapshot().commandMs, 0);
  stats.add(command('last', 60, 70));
  stats.add(command('later', 30, 45));
  stats.add(command('first', 10, 20));
  stats.add(command('inner', 11, 12));
  stats.add(command('first', 1, 100));
  assert.equal(stats.snapshot().commandMs, 35);
  stats.add(command('bridge', 15, 35));
  assert.equal(stats.snapshot().commandMs, 45);
  assert.equal(stats.snapshot().toolCalls, 0);
  assert.equal(stats.snapshot().replyMs, null);
});

test('first Token belongs to a completed turn, counts once and preserves a measured zero', () => {
  const stats = new MetricAccumulator(threadA);
  const complete = (turn_id: string, time_to_first_token_ms?: number) =>
    event('task_complete', { turn_id, time_to_first_token_ms });
  stats.add(start);
  stats.add(msg('one', 4, 10, 400));
  const pending = stats.snapshot();
  stats.add(complete('t', 0));
  stats.add(complete('t', 2000));
  stats.add(event('task_started', { turn_id: 'b' }));
  stats.add(item('AgentMessage', 'two', { turn_id: 'b', started_at_ms: 410, completed_at_ms: 810, content_token_count: 4 }));
  stats.add(event('turn_aborted', { turn_id: 'b', time_to_first_token_ms: 800 }));
  stats.add(event('task_started', { turn_id: 'c' }));
  stats.add(complete('c', 600));
  stats.add(complete('d'));
  stats.add(complete('e', -1));
  const m = stats.snapshot();
  assert.equal(pending.trend[0]?.turnFirstTokenMs, null);
  assert.deepEqual(m.trend.map(p => p.turnFirstTokenMs), [0, null]);
  assert.equal(m.turns, 4);
  assert.equal(m.firstTokenMs, null);
  assert.equal(m.firstTokenSamples, 2);
  assert.equal(m.meanFirstTokenMs, 300);
});

test('cache follows a usage batch independently of desktop mirrors, gaps and turn boundaries', () => {
  const stats = new MetricAccumulator(threadA);
  const record = (response_id: string, cached: number) => ({ type: 'token_usage_record',
    payload: { turn_id: 't', response_id, usage: count(100, cached, 5) } });
  stats.add(start);
  stats.add(sample());
  stats.add(msg('one', 4, 0, 400));
  stats.add(msg('two', 4, 400, 400));
  stats.add(record('a', 15));
  stats.add(msg('three', 4, 800, 400));
  stats.add(record('a', 59));
  stats.add(sample(count(100, 15, 5)));
  stats.add(record('b', 0));
  stats.add(msg('four', 4, 1200, 400));
  stats.skipped();
  stats.add(record('c', 88));
  stats.add(msg('five', 4, 1600, 400));
  stats.add(event('turn_aborted', { turn_id: 't' }));
  stats.add(sample(count(100, 98, 1)));
  assert.deepEqual(stats.snapshot().trend.map(p => p.cache), [15, 15, 0, null, null]);
  assert.equal(stats.snapshot().responses, 3);
});

test('pending totals survive stale mirrors, clear on the matching cumulative record and reset at a compaction or revision', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  stats.add(sample());
  const next = count(100, 30, 10);
  const raw = (id: string) => ({ type: 'token_usage_record', payload: { turn_id: 't', response_id: id,
    usage: next, thread_token_usage: count(5000, 999, 501) } });
  stats.add(raw('new'));
  const pending = stats.snapshot();
  assert.equal(pending.usagePending, true);
  assert.equal(pending.total?.total, 900);
  stats.add(event('token_count', { info: null }));
  stats.add(sample());
  stats.add(event('token_count', { info: { last_token_usage: next } }));
  assert.equal(stats.snapshot().usagePending, true);
  stats.add(sample(next, 200, count(900, 230, 110)));
  assert.equal(stats.snapshot().usagePending, false);
  assert.equal(stats.snapshot().total?.total, 1010);
  stats.add(raw('compressed'));
  stats.add({ type: 'compacted', payload: { window_id: 'new' } });
  assert.equal(stats.snapshot().usagePending, false);
  assert.equal(stats.snapshot().total?.total, 1010);
  stats.add(raw('last'));
  assert.equal(stats.snapshot().usagePending, true);
  stats.beginRevision();
  assert.equal(stats.snapshot().usagePending, false);
  assert.equal(stats.snapshot().total, null);
});

test('step categories are allowlisted, stable across snapshots, and timed turns do not reuse previous durations', () => {
  const stats = new MetricAccumulator(threadA);
  const timestamp = '2026-01-02T02:12:55.500Z';
  stats.add({ ...start, timestamp });
  stats.add(item('UserMessage', 'u'));
  stats.add(item('UserMessage', 'u'));
  stats.add(item('private-kind', 'id'));
  stats.add(item('__proto__', 'rogue'));
  const m = stats.snapshot();
  assert.deepEqual(m.stepCounts, { UserMessage: 1, Other: 2 });
  assert.equal(m.steps, 3);
  assert.equal(m.turnStartedAtMs, Date.parse(timestamp));
  assert.equal(m.turnRunning, true);
  stats.add(msg('last', 15, 1, 600));
  assert.deepEqual(m.stepCounts, { UserMessage: 1, Other: 2 });
  stats.add(event('task_complete', { turn_id: 't', duration_ms: 6000, time_to_first_token_ms: 4814 }));
  const completed = stats.snapshot();
  assert.deepEqual([completed.turnRunning, completed.turnStartedAtMs, completed.turnDurationMs], [false, null, 6000]);
  stats.add(event('task_started', { turn_id: 'b' }));
  assert.deepEqual([stats.snapshot().turnRunning, stats.snapshot().turnDurationMs], [true, null]);
  stats.add(event('task_complete', { turn_id: 'b', duration_ms: 6000, time_to_first_token_ms: 4815 }));
  assert.equal(stats.snapshot().meanFirstTokenMs, 4814.5);
  stats.add(event('task_started', { turn_id: 'c' }));
  stats.add(event('task_complete', { turn_id: 'c', duration_ms: 100, time_to_first_token_ms: 500 }));
  assert.equal(stats.snapshot().firstTokenMs, null);
  stats.add(event('task_started', { turn_id: 'd' }));
  stats.add(event('task_complete', { turn_id: 'd', error: {}, time_to_first_token_ms: 20 }));
  assert.equal(stats.snapshot().turns, 3);
  assert.equal(stats.snapshot().firstTokenSamples, 2);
  stats.add(event('task_started', { turn_id: 'e' }));
  stats.add(event('turn_aborted', { turn_id: 'e' }));
  assert.equal(stats.snapshot().turnRunning, false);
  assert.equal(stats.snapshot().turnDurationMs, null);
  assert.doesNotMatch(JSON.stringify(stats.snapshot()), /private-kind|__proto__|rogue/);
});

test('late records and repeated desktop snapshots cannot take the new turn’s input or cache', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(sample());
  stats.add(start);
  stats.add({ type: 'turn_context', payload: { turn_id: 't', model: 'current' } });
  stats.add(content('message', { role: 'user', content: '12345678' }));
  stats.add(content('message', { role: 'assistant', content: 'x'.repeat(80) }));
  stats.add(msg('one', 4, 0, 400));
  stats.add(sample());
  stats.add({ type: 'token_usage_record', payload: {
    turn_id: 'old', response_id: 'previous', model: 'old', usage: count(10, 9, 4),
  } });
  stats.add(event('token_count', { turn_id: 'old', info: { last_token_usage: count(10, 9, 4) } }));
  stats.add(sample(count(90, 9, 2)));
  const m = stats.snapshot();
  assert.equal(m.model, 'current');
  assert.equal(m.breakdown?.messages, 2);
  assert.equal(m.trend[0]?.cache, 10);
  assert.equal(m.responses, 1);
});

test('distinct response IDs with identical token counts still update the message breakdown', () => {
  const stats = new MetricAccumulator(threadA);
  stats.add(start);
  for (const id of ['first', 'second']) {
    stats.add(content('message', { role: 'user', content: 'abcd' }));
    stats.add({ type: 'token_usage_record', payload: { response_id: id, usage: live } });
  }
  assert.equal(stats.snapshot().responses, 2);
  assert.equal(stats.snapshot().breakdown?.messages, 2);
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
