import assert from 'node:assert/strict';
import { appendFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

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
