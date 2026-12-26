import assert from 'node:assert/strict';
import { appendFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const leaf = '019cf000-0000-7000-8000-000000000003';
const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const event = (type: string, fields: object) => line('event_msg', { type, ...fields });
const usage = (input: number, output: number) => ({
  input_tokens: input, cached_input_tokens: input / 2, output_tokens: output, total_tokens: input + output,
});
const response = (n: number, output: number) => line('token_usage_record', {
  thread_id: threadA, turn_id: 't' + n, response_id: 'r' + n, model: 'test-model', usage: usage(n * 100, output),
});

function turn(n: number, output: number, cumulativeOutput: number) {
  const turn_id = 't' + n, start = n * 2000;
  return event('task_started', { turn_id }) +
    line('response_item', { type: 'function_call', call_id: 'call' + n }) +
    event('item_completed', { turn_id, item: { type: 'CommandExecution', id: 'c' + n },
      started_at_ms: start, completed_at_ms: start + 250 }) +
    event('item_completed', { turn_id, item: { type: 'AgentMessage', id: 'a' + n },
      started_at_ms: start + 250, completed_at_ms: start + 1250, content_token_count: output }) +
    response(n, output) +
    event('token_count', { turn_id, info: { model_context_window: 2000,
      last_token_usage: usage(n * 100, output), total_token_usage: usage(50 * n * (n + 1), cumulativeOutput) } }) +
    event('task_complete', { turn_id, time_to_first_token_ms: n * 100 });
}

function boundary(thread_id: string, prefix: string) {
  return { thread_id, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: prefix.split('\n').length - 1 };
}

async function fixture(t: TestContext, invalid?: 'end_byte_offset' | 'end_ordinal_exclusive') {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, '项目');
  const revision = (id: string) => file.replace('.jsonl', '_' + id + '.jsonl');
  const header = (history_base?: ReturnType<typeof boundary>) => line('session_meta', { id: threadA, cwd, history_base });
  // Only the metric reader inherits these rows. The old workspace and an
  // unfinished turn must not affect the active file's Git checks.
  const original = header() + turn(1, 80, 80) + turn(2, 100, 180) +
    event('task_started', { turn_id: 'old' }) +
    line('turn_context', { turn_id: 'old', cwd: join(home, 'old'), runtime_workspace_roots: [home] });
  await writeFile(file, original + turn(8, 900, 1080));
  const base = boundary(threadA, original);
  if (invalid) base[invalid]--;
  const middle = header(base) + (invalid ? '' : response(2, 100)) + turn(3, 20, 200);
  const active = revision(invalid ? threadB : leaf);
  await writeFile(revision(threadB), invalid ? middle : middle + turn(9, 950, 1150));
  if (!invalid) await writeFile(active, header(boundary(threadB, middle)) + turn(4, 40, 240));
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, active);
  } finally { db.close(); }
  const resolved = await resolveThread(threadA, home);
  assert.ok(resolved.state === 'bound');
  assert.equal(resolved.workspace.rollout, active);
  return { reader: new MetricsReader(resolved.workspace), active, cwd };
}

async function snapshot(reader: MetricsReader) {
  for (let i = 0; i < 8; i++) {
    const view = await reader.read();
    if (view === 'loading') continue;
    assert.ok(typeof view === 'object');
    return view;
  }
  return assert.fail('The small history chain did not finish loading');
}

test('replays only retained ancestor prefixes once, keeping Git state and offsets local to the active file', async t => {
  const { reader, active, cwd } = await fixture(t);
  const m = await snapshot(reader);
  assert.equal(m.partial, false);
  assert.deepEqual([m.turns, m.responses, m.toolCalls, m.steps, m.commandMs, m.replyMs], [4, 4, 4, 8, 1000, 4000]);
  assert.deepEqual(m.trend.map(p => p.output), [80, 100, 20, 40]);
  assert.deepEqual([m.speed, m.mean, m.peak, m.meanFirstTokenMs], [40, 60, 80, 250]);
  assert.deepEqual([m.speedTokens, m.speedSamples, m.speedDurationMs], [240, 4, 4000]);
  assert.deepEqual(m.total, { input: 1000, cached: 500, output: 240, total: 1240 });
  assert.equal(m.used, 440);
  assert.equal(reader.activity().cwd, cwd);
  assert.deepEqual(reader.activity().roots, []);
  assert.deepEqual(reader.idleEnd(), { turn: 't4', bytes: (await stat(active)).size });
  assert.equal(await reader.isCurrent(), true);
  assert.deepEqual(await snapshot(reader), m);

  await appendFile(active, turn(5, 30, 270));
  assert.equal(await reader.isCurrent(), false);
  const appended = await snapshot(reader);
  assert.deepEqual([appended.turns, appended.responses, appended.commandMs, appended.total?.total], [5, 5, 1250, 1770]);
  assert.deepEqual(appended.trend.map(p => p.output), [80, 100, 20, 40, 30]);
  assert.deepEqual(reader.idleEnd(), { turn: 't5', bytes: (await stat(active)).size });
});

for (const invalid of ['end_byte_offset', 'end_ordinal_exclusive'] as const) {
  test('a mismatched ' + invalid + ' discards inherited metrics and marks the active sample partial', async t => {
    const { reader } = await fixture(t, invalid);
    const m = await snapshot(reader);
    assert.equal(m.partial, true);
    assert.deepEqual([m.turns, m.responses, m.toolCalls, m.commandMs, m.used, m.total?.total], [1, 1, 1, 250, 320, 800]);
    assert.deepEqual(m.trend.map(p => p.output), [20]);
  });
}

test('large history can be cancelled and reloaded, without leaking a previous window or losing prompt weights', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'large');
  const active = file.replace('.jsonl', '_' + threadB + '.jsonl');
  const meta = { id: threadA, cwd, base_instructions: 'root' };
  const prefix = line('session_meta', meta) +
    line('response_item', { type: 'message', role: 'developer', content: '12345678' }) +
    line('world_state', { ignored: '字'.repeat(96000) }).repeat(16) + turn(1, 80, 80);
  await writeFile(file, prefix + turn(9, 950, 1030));
  await writeFile(active, line('session_meta', { ...meta, history_base: boundary(threadA, prefix) }));
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, active);
  } finally { db.close(); }
  const result = await resolveThread(threadA, home);
  assert.ok(result.state === 'bound');
  const reader = new MetricsReader(result.workspace);
  assert.equal(await reader.read(), 'loading');
  assert.equal(reader.matchesTurn('t1'), false);
  assert.equal(reader.idleEnd(), undefined);
  await reader.close();
  const waiting = await snapshot(reader);
  assert.equal(waiting.turns, 1);
  assert.equal(waiting.total, null);
  assert.equal(waiting.used, null);
  assert.equal(reader.matchesTurn('t1'), false);
  await appendFile(active, turn(2, 100, 180));
  const current = await snapshot(reader);
  assert.equal(current.turns, 2);
  assert.equal(current.used, 300);
  assert.equal(current.breakdown?.prompt, 3);
  assert.equal(current.partial, false);
});
