import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BroadcastChannel } from 'node:worker_threads';
import { createAssistant } from '../../scripts/desktop-plugin-runtime.ts';
import { releases } from '../../scripts/local-release-store.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function fixture(t: TestContext) {
  const root = await tempdir(t);
  const git = await makeRepo(root);
  git('switch', '-c', 'biyi');
  const builds = releases(root);
  const src = join(root, 'src/bootstrap');
  await mkdir(src, { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  // A real Worker waits for the test's acknowledgement before completing each
  // operation, so checkout happens inside the operation without timer races.
  const channel = new BroadcastChannel(root);
  t.after(() => channel.close());
  const log: string[] = [];
  let interrupt = '';
  channel.onmessage = ({ data }) => {
    log.push(data.step);
    if (interrupt === data.step) git('switch', 'main');
    channel.postMessage(data.threadId);
  };
  async function publish(version: 'old' | 'next') {
    await writeFile(join(src, 'desktop-plugin-worker.ts'), `
      import { BroadcastChannel, parentPort, threadId, workerData } from 'node:worker_threads';
      const channel = new BroadcastChannel(workerData.home);
      let ticks = 0;
      parentPort.on('message', ({ op, id }) => {
        const step = '${version}:' + (op === 'tick' ? op + ++ticks : op);
        channel.onmessage = ({ data }) => {
          if (data !== threadId) return;
          channel.onmessage = null;
          parentPort.postMessage({ id, ok: true, summary: { windows: ${version === 'old' ? 1 : 2}, counts: { bound: 1 } } });
        };
        channel.postMessage({ step, threadId });
      });
    `);
    return builds.publish(await builds.fingerprint(), version === 'next' ? async () => {} : undefined);
  }
  return {
    git, builds, publish, log,
    create: () => createAssistant({ home: root, port: 0, expectedPath: '/' }, root),
    pointer: (name: 'accepted' | 'rejected') => readFile(join(root, '.runtime', name), 'utf8'),
    interruptAt(step: string) { log.length = 0; interrupt = step; },
  };
}

test('cold automatic startup cancels if checkout happens before start, during prepare or during mount', async t => {
  const f = await fixture(t);
  const key = await f.publish('next');
  for (const step of ['before-start', 'next:prepare', 'next:tick1']) {
    f.interruptAt(step);
    const app = await f.create();
    try {
      if (step === 'before-start') f.git('switch', 'main');
      await assert.rejects(app.start());
      assert.equal(f.git('branch', '--show-current'), 'main');
      if (step !== 'next:tick1') assert.ok(!f.log.includes('next:tick1'));
      await assert.rejects(f.pointer('accepted'), { code: 'ENOENT' });
      await assert.rejects(f.pointer('rejected'), { code: 'ENOENT' });
    } finally { await app.stop(); }
    f.git('switch', 'biyi');
    assert.equal(await f.builds.request(), key);
  }
  f.interruptAt('');
  const app = await f.create();
  try {
    assert.equal((await app.start()).windows, 2);
    assert.equal(await f.pointer('accepted'), key);
  } finally { await app.stop(); }
});

test('checkout during handover keeps the original worker and leaves the same candidate retryable', async t => {
  const f = await fixture(t);
  const old = await f.publish('old');
  await f.builds.accept(old);
  const app = await f.create();
  try {
    assert.equal((await app.start()).windows, 1);
    const key = await f.publish('next');
    for (const step of ['next:prepare', 'old:pause', 'next:tick1', 'next:tick2']) {
      f.interruptAt(step);
      assert.equal(await app.update(), 'unchanged', step);
      assert.equal(f.git('branch', '--show-current'), 'main');
      assert.equal(await f.pointer('accepted'), old);
      await assert.rejects(f.pointer('rejected'), { code: 'ENOENT' });
      if (step === 'next:prepare') assert.ok(!f.log.includes('old:pause'));
      if (step === 'next:prepare' || step === 'old:pause') assert.ok(!f.log.includes('next:tick1'));
      if (step === 'next:tick1') assert.ok(!f.log.includes('next:tick2'));
      assert.equal((await app.tick()).windows, 1);
      assert.ok(!f.log.includes('old:tick1'), 'old worker must retain its tick counter');
      const count = f.log.length;
      assert.equal(await app.update(), 'unchanged');
      assert.ok(!f.log.slice(count).some(event => event.startsWith('next:')));
      f.git('switch', 'biyi');
      assert.equal(await f.builds.request(), key);
    }
    f.interruptAt('');
    assert.equal(await app.update(), 'updated');
    assert.equal((await app.tick()).windows, 2);
    assert.equal(await f.pointer('accepted'), key);
  } finally { await app.stop(); }
});
