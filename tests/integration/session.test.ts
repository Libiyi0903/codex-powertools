import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { zstdCompressSync } from 'node:zlib';
import { join, toNamespacedPath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { resolveThread, verifyCompletedTurn, verifyWorkspaceIndex } from '../../src/adapters/local-session/thread-index.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';

test('matches just the selected thread and retains no transcript or unknown metadata', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, '示例项目');
  await makeSession(home, threadB, 'later');
  await appendFile(file, 'incomplete record');
  assert.deepEqual(await resolveThread(threadA, home), {
    state: 'bound', workspace: { threadId: threadA, cwd, label: '示例项目', rollout: file },
  });
});

test('rejects input outside UUIDv7 and never picks a thread by recency', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'x');
  for (const id of ['', '../' + threadA, 'cloud:' + threadB, 'not-a-thread', threadB.replace('-7000-', '-4000-')]) {
    assert.equal((await resolveThread(id, home)).state, 'unsupported-id');
  }
  assert.equal((await resolveThread(threadB, home)).state, 'not-found');
  await makeSession(home, threadA, 'y', '12-01-00');
  assert.equal((await resolveThread(threadA, home)).state, 'ambiguous-file');
});

test('rejects a mismatched id, relative directory, malformed header and unbounded first line', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'x');
  for (const row of [
    { type: 'session_meta', payload: { id: threadB, cwd } },
    { type: 'session_meta', payload: { id: threadA, cwd: '../elsewhere' } },
    { type: 'turn_context', payload: { id: threadA, cwd } },
    { type: 'session_meta', payload: { id: threadA, cwd, data: 'x'.repeat(1024 * 1024) } },
  ]) {
    await writeFile(file, JSON.stringify(row) + '\n');
    assert.equal((await resolveThread(threadA, home)).state, 'invalid-meta');
  }
  await writeFile(file, 'garbled\n');
  assert.equal((await resolveThread(threadA, home)).state, 'invalid-meta');
});

test('the active rollout can move across days and must use its own history projection', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'project');
  const original = await resolveThread(threadA, home);
  assert.ok(original.state === 'bound');
  const dir = join(home, 'sessions', '2026', '12', '22');
  await mkdir(dir, { recursive: true });
  const name = 'rollout-2026-12-22T21-53-45-' + threadA + '_' + threadB + '.jsonl';
  const revision = join(dir, name);
  await copyFile(file, revision);
  const index = new DatabaseSync(join(home, 'state_5.sqlite'));
  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  try {
    index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    const point = index.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,0)');
    point.run(threadA, toNamespacedPath(revision));
    const active = await resolveThread(threadA, home);
    assert.ok(active.state === 'bound');
    assert.equal(active.workspace.rollout, revision);
    assert.equal(await verifyWorkspaceIndex(original.workspace, home), false);
    assert.equal(await verifyWorkspaceIndex(active.workspace, home), true);
    history.exec('CREATE TABLE thread_turns(thread_id, turn_id, status, completed_at, rollout_end_byte_offset, rollout_ordinal);' +
      'CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
    for (const version of [threadA, threadB]) {
      history.prepare("INSERT INTO thread_turns VALUES (?, 'turn', 'completed', 1, 42, 1)").run(version);
      history.prepare('INSERT INTO thread_history_projection_state VALUES (?,42)').run(version);
      assert.equal(await verifyCompletedTurn(active.workspace, 'turn', 42, home), version === threadB);
    }
    point.run(threadA, file);
    assert.deepEqual(await resolveThread(threadA, home), original);
  } finally { history.close(); index.close(); }
});

test('invalid or missing indexed rollouts never fall back to the old reading', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'project');
  const other = await makeSession(home, threadB, 'other');
  const revision = file.replace('.jsonl', '_' + threadB + '.jsonl');
  const index = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    const point = index.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,0)');
    for (const path of [join(home, 'elsewhere.jsonl'), file.replace('.jsonl', '_junk.jsonl'),
      file.replace(threadA, threadB + '_' + threadA)]) {
      await copyFile(file, path);
      point.run(threadA, path);
      assert.notEqual((await resolveThread(threadA, home)).state, 'bound');
    }
    point.run(threadA, revision);
    assert.equal((await resolveThread(threadA, home)).state, 'not-found');
    await copyFile(other.file, revision);
    assert.equal((await resolveThread(threadA, home)).state, 'invalid-meta');
    await copyFile(file, revision);
    index.exec('UPDATE threads SET archived = 1');
    assert.notEqual((await resolveThread(threadA, home)).state, 'bound');
    index.exec('DROP TABLE threads');
    assert.notEqual((await resolveThread(threadA, home)).state, 'bound');
  } finally { index.close(); }
});

test('compressed history uses decoded offsets and rejects cycles, missing versions and foreign creators', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'project');
  const revision = file.replace('.jsonl', '_' + threadB + '.jsonl');
  const index = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    index.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, revision);
  } finally { index.close(); }
  const meta = (creator_user_id: string, history_base?: object) => JSON.stringify({
    type: 'session_meta', payload: { id: threadA, cwd, creator_user_id, history_base },
  }) + '\n';
  const done = (turn_id: string) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id } }) + '\n';
  const prefix = meta('first') + done('保留');
  const history = { thread_id: threadA, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: 2 };
  const active = (base: object) => writeFile(revision, meta('first', base) + done('new'));
  const check = async (turns: number, partial: boolean) => {
    const binding = await resolveThread(threadA, home);
    assert.ok(binding.state === 'bound');
    const reader = new MetricsReader(binding.workspace);
    const m = await reader.readBurst(() => true);
    assert.ok(typeof m === 'object');
    assert.equal(m.turns, turns);
    assert.equal(m.partial, partial);
  };
  await active(history);
  await rename(file, file + '.unused');
  await check(1, true);
  await writeFile(file + '.zst', zstdCompressSync(Buffer.from(prefix + done('discarded'))));
  await check(2, false);
  const verified = await resolveThread(threadA, home);
  assert.ok(verified.state === 'bound');
  await writeFile(revision, meta('other', history) + done('new'));
  assert.equal(await new MetricsReader(verified.workspace).read(), 'unavailable');
  await active({ ...history, thread_id: threadB });
  await check(1, true);
  await active(history);
  await writeFile(file + '.zst', zstdCompressSync(Buffer.from(meta('other') + done('保留'))));
  await check(1, true);
});
