import assert from 'node:assert/strict';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { controls, runHost } from '../../scripts/desktop-plugin-host.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { releases } from '../../scripts/local-release-store.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function setup(t: TestContext) {
  const root = await tempdir(t);
  const io = controls(root);
  await io.initialize();
  const cancel = new AbortController();
  const pipe: DesktopPipe = {
    signal: cancel.signal,
    close: () => cancel.abort(),
    async rpc<T>(method: string) {
      if (method === 'Browser.getVersion') return { protocolVersion: '1.3' } as T;
      assert.equal(method, 'Target.getTargets');
      return { targetInfos: [{ type: 'page', url: 'app://-/index.html' }] } as T;
    },
  };
  const builds = releases(root);
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  await mkdir(join(root, 'src/adapters/desktop'), { recursive: true });
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), `
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    export const armed = home => existsSync(join(home, 'fault'));
  `);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const arm = join(root, 'fault');
  async function publish(version: string, faulty: boolean | 'late' | 'malformed' = false) {
    await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), `
      import { parentPort, workerData } from 'node:worker_threads';
      import { armed } from '../adapters/desktop/worker-pipe-client.ts';
      // ${version}
      const fault = ${JSON.stringify(faulty)};
      let polls = 0;
      parentPort.on('message', ({ id, op }) => {
        if (fault && op !== 'pause' && armed(workerData.home) &&
            (fault !== 'late' || (op === 'tick' && ++polls === 3))) {
          if (fault === 'malformed') return parentPort.postMessage({ id, ok: true, summary: { windows: 1 } });
          if (op === 'tick') throw new Error('PRIVATE_EXCEPTION ' + workerData.home);
          return parentPort.postMessage({ id, ok: false, reason: 'PRIVATE_EXCEPTION' });
        }
        parentPort.postMessage({ id, ok: true, summary: { windows: 1, counts: { bound: 1 } } });
      });
    `);
    return builds.publish(await builds.fingerprint());
  }
  let running: Promise<void> | undefined, failed: unknown;
  t.after(async () => { cancel.abort(); await running; });
  const state = async () => JSON.parse(await readFile(io.state, 'utf8').catch(() => '{}'));
  const until = async (test: (s: Awaited<ReturnType<typeof state>>) => boolean) => {
    for (let i = 0; i < 300; i++) {
      if (failed) throw failed;
      const current = await state();
      if (test(current)) return current;
      await wait(30);
    }
    assert.fail('Host state timed out: ' + JSON.stringify(await state()));
  };
  async function failThroughThirdAttempt() {
    // Suspension can overwrite the third retry before a file poll sees it.
    // Observe its completed write once per fault, without holding state.json
    // open across the host's atomic rename on Windows.
    const record = io.record;
    const third = Promise.withResolvers<Parameters<typeof record>[0]>();
    io.record = async state => {
      await record(state);
      if (state.phase === 'starting' && state.recovery?.attempts === 3) third.resolve(state);
    };
    try {
      await writeFile(arm, '');
      return await third.promise;
    } finally {
      io.record = record;
    }
  }
  return {
    root, arm, io, pipe, publish, until, failThroughThirdAttempt,
    start() { running = runHost(pipe, io, root, root, 40).catch(error => { failed = error; }); },
    pointer: (name: string) => readFile(join(root, '.runtime', name), 'utf8'),
    async command(action: 'pause' | 'resume' | 'stop') {
      const tmp = io.command + '.tmp';
      await writeFile(tmp, JSON.stringify({ run: io.run, action }));
      await rename(tmp, io.command);
    },
    async finished(phase: 'stopped' | 'client-closed') {
      // The terminal state is written only once. Do not race its rename
      // with a polling reader. Check the actual file after the host exits.
      assert.ok(running);
      await running;
      if (failed) throw failed;
      assert.equal((await state()).phase, phase);
    },
  };
}

test('accepted worker crash and failed remounts restore the previous build on the original pipe', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const good = await f.publish('stable');
  f.start();
  await f.until(s => s.phase === 'connected');
  const bad = await f.publish('trial', true);
  await f.until(s => s.phase === 'connected' && s.release === bad.slice(0, 10));
  assert.equal(await f.pointer('accepted'), bad);
  await writeFile(f.arm, '');
  const result = await f.until(s => s.phase === 'connected' && s.update === 'rolled-back');
  assert.equal(result.release, good.slice(0, 10));
  assert.equal(result.run, f.io.run);
  assert.equal(result.summary.counts.bound, 1);
  assert.equal(await f.pointer('accepted'), good);
  assert.equal(await f.pointer('rejected'), bad);
  assert.equal(f.pipe.signal.aborted, false);
  assert.equal(result.recovery.first, 'worker-error');
  assert.equal(result.recovery.reason, 'worker-refused');
  assert.equal(result.recovery.attempts, 3);
  assert.equal(result.recovery.result, 'restored');
  const record = await f.pointer('desktop-host/recovery.json');
  assert.doesNotMatch(record, /PRIVATE_EXCEPTION|powertools-unit|[\\/]/);
  assert.deepEqual(JSON.parse(record).recovery, result.recovery);
  await f.command('stop');
  await f.finished('stopped');
  assert.equal(f.pipe.signal.aborted, false);
});

for (const mode of ['late', 'malformed'] as const) {
  test('unhealthy accepted build rolls back after repeated ' + mode + ' worker replies', async t => {
    const f = await setup(t);
    const stable = await f.publish('stable');
    f.start();
    await f.until(s => s.phase === 'connected');
    const trial = await f.publish('trial', mode);
    await f.until(s => s.release === trial.slice(0, 10));
    await writeFile(f.arm, '');
    const status = await f.until(s => s.phase === 'connected' && s.update === 'rolled-back');
    assert.equal(status.recovery.reason, mode === 'late' ? 'worker-error' : 'worker-protocol');
    assert.equal(status.recovery.attempts, 3);
    assert.equal(await f.pointer('accepted'), stable);
    assert.equal(await f.pointer('rejected'), trial);
    assert.equal(f.pipe.signal.aborted, false);
  });
}

test('no fallback keeps control and the pipe alive and accepts a newly published repair', { timeout: 30000 }, async t => {
  const f = await setup(t);
  await f.publish('first', true);
  f.start();
  await f.until(s => s.phase === 'connected');
  const retry = await f.failThroughThirdAttempt();
  assert.equal(retry.summary, undefined);
  assert.equal(f.pipe.signal.aborted, false);
  const fixed = await f.publish('fixed');
  const result = await f.until(s => s.phase === 'connected' && s.release === fixed.slice(0, 10));
  assert.equal(result.recovery.result, 'restored');
  assert.equal(await f.pointer('accepted'), fixed);
  f.pipe.close();
  await f.finished('client-closed');
});

test('exhausted accepted build stays idle, accepts a new repair and never auto-resumes a user pause', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const failed = await f.publish('failed', true);
  f.start();
  await f.until(s => s.phase === 'connected');
  await writeFile(f.arm, '');
  const stopped = await f.until(s => s.phase === 'paused' && s.update === 'suspended');
  assert.equal(stopped.recovery.attempts, 3);
  assert.equal(stopped.recovery.waitingForFix, true);
  await wait(200);
  assert.equal((await f.until(s => s.phase === 'paused')).recovery.attempts, 3);
  const next = await f.publish('repair');
  const restored = await f.until(s => s.phase === 'connected' && s.release === next.slice(0, 10));
  assert.equal(restored.recovery.result, 'restored');
  assert.equal(await f.pointer('rejected'), failed);
  assert.equal(f.pipe.signal.aborted, false);
  await f.command('pause');
  await f.until(s => s.phase === 'paused' && s.update !== 'suspended');
  await f.publish('later');
  await wait(180);
  assert.equal(await f.pointer('accepted'), next);
  await f.command('stop');
  await f.finished('stopped');
});

test('pause and stop remain responsive during recovery and transient failures can resume', { timeout: 30000 }, async t => {
  const f = await setup(t);
  const key = await f.publish('first', true);
  f.start();
  await f.until(s => s.phase === 'connected');
  await f.failThroughThirdAttempt();
  await f.command('pause');
  await f.until(s => s.phase === 'paused' && s.update !== 'suspended');
  await unlink(f.arm);
  await f.command('resume');
  const resumed = await f.until(s => s.phase === 'connected' && s.release === key.slice(0, 10));
  assert.equal(resumed.recovery.result, 'restored');
  await f.failThroughThirdAttempt();
  await f.command('stop');
  await f.finished('stopped');
  assert.equal(f.pipe.signal.aborted, false);
});

test('a status write error cannot retire a healthy worker or change the accepted version', async t => {
  const f = await setup(t);
  const first = await f.publish('only');
  const record = f.io.record;
  let blocked = 0;
  f.io.record = async state => {
    if (state.phase === 'connected' && blocked++ < 4) throw new Error('PRIVATE_EXCEPTION');
    await record(state);
  };
  f.start();
  const status = await f.until(s => s.phase === 'connected');
  assert.equal(status.release, first.slice(0, 10));
  assert.equal(status.recovery, undefined);
  assert.equal(f.pipe.signal.aborted, false);
});
