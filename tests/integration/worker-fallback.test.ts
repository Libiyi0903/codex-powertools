import assert from 'node:assert/strict';
import fs, { mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { controls, runHost } from '../../scripts/desktop-plugin-host.ts';
import { createAssistant, recoverLastRelease } from '../../scripts/desktop-plugin-runtime.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { releases, WatchInterrupted } from '../../scripts/local-release-store.ts';
import { readState, stateFile } from '../../scripts/installer/state.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

// The failure is deliberately armed only after both handover probes and the
// accepted pointer have succeeded. A candidate rejected during handover
// exercises a different path, while the original worker is still alive.
function worker(version: 'A' | 'B') {
  return `
    import { parentPort, workerData } from 'node:worker_threads';
    import { existsSync } from 'node:fs';
    import { trace } from '../adapters/desktop/worker-pipe-client.ts';
    import { join } from 'node:path';
    const version = '${version}';
    const mark = event => trace(workerData.home, version, event);
    parentPort.on('message', ({ id, op }) => {
      const broken = version === 'B' && existsSync(join(workerData.home, 'fault'));
      if (op === 'prepare') {
        mark(broken ? 'prepare-failed' : 'prepare');
        parentPort.postMessage({ id, ok: !broken, supportsSettingsOnly: true });
      } else if (op === 'tick') {
        if (broken) { mark('crash'); process.exit(73); }
        mark('tick');
        parentPort.postMessage({ id, ok: true, summary: { windows: 1, counts: { bound: 1 } } });
      } else if (op === 'pause') {
        parentPort.postMessage({ id, ok: true });
      }
    });
  `;
}

async function fixture(t: TestContext) {
  const root = await tempdir(t);
  const home = join(root, 'fixture');
  const store = releases(root);
  await mkdir(home);
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git/HEAD'), 'ref: refs/heads/biyi\n');
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  await mkdir(join(root, 'src/adapters/desktop'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), `
    import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    export const trace = (home, version, event) =>
      appendFileSync(join(home, 'trace'), version + ':' + event + '\\n');
  `);
  async function edit(version: 'A' | 'B' | 'C') {
    await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'),
      version === 'C' ? worker('A') + '\n// fixed' : worker(version));
  }
  async function publish(version: 'A' | 'B' | 'C', automatic = true) {
    await edit(version);
    return store.publish(await store.fingerprint(), automatic ? async () => {} : undefined);
  }
  const a = await publish('A');
  return { root, home, store, publish, edit, a };
}

test('a late worker crash and failed re-prepare restore the previous verified release on the same pipe', async t => {
  const { root, home, store, publish, a } = await fixture(t);
  const controller = new AbortController();
  const pipe: DesktopPipe = {
    signal: controller.signal,
    close() { controller.abort(); },
    async rpc<T>(method: string) {
      if (method === 'Browser.getVersion') return { protocolVersion: '1.3' } as T;
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', url: 'app://-/index.html' }] } as T;
      throw new Error('Unexpected desktop call: ' + method);
    },
  };
  const io = controls(root);
  await io.initialize();
  const seen: string[] = [];
  const record = io.record;
  io.record = async state => {
    await record(state);
    if (state.phase === 'connected' && state.summary?.counts.bound === 1 && state.release) seen.push(state.release);
  };
  let b = '', armed = false;
  io.next = async () => {
    if (!b && seen.at(-1) === a.slice(0, 10)) {
      assert.equal((await store.initial(true)).request, a);
      b = await publish('B');
    } else if (b && !armed && seen.at(-1) === b.slice(0, 10)) {
      assert.equal((await store.initial(true)).request, b);
      await writeFile(join(home, 'fault'), 'fail B');
      armed = true;
    } else if (armed && seen.slice(-3).every(r => r === a.slice(0, 10))) {
      return 'stop' as const;
    }
  };
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    await runHost(pipe, io, root, home, 10);
  } catch (error) {
    t.diagnostic((await readFile(join(home, 'trace'), 'utf8')).trim().replaceAll('\n', ' '));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const trace = await readFile(join(home, 'trace'), 'utf8');
  assert.match(trace, /B:crash\nB:prepare-failed\nB:prepare-failed\nA:prepare\nA:tick/);
  const log = await readFile(join(root, '.runtime/desktop-host/failures.jsonl'), 'utf8');
  const events = log.trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(events.map(e => [e.stage, e.reason]), [
    ['tick', 'worker-exit'], ['prepare', 'worker-refused'], ['prepare', 'worker-refused'],
    ['recovery', 'rollback'],
  ]);
  assert.equal(events[3].release, b.slice(0, 10));
  assert.equal(pipe.signal.aborted, false);
  assert.equal((await store.initial(true)).request, a);
  assert.notEqual(await store.request(), b);
  assert.deepEqual(seen.slice(-3), Array(3).fill(a.slice(0, 10)));
});

test('only an accepted successor can roll back, and automatic retries quarantine identical bytes', async t => {
  const { root, store, publish, edit, a } = await fixture(t);
  await store.accept(a);
  assert.equal(await recoverLastRelease(root, a), false);
  const b = await publish('B');
  assert.equal(await recoverLastRelease(root, b), false);
  await store.accept(b);
  const stale = store.candidate()!;
  assert.equal(await recoverLastRelease(root, b.slice(0, 10)), false);
  assert.equal(await recoverLastRelease(root, b), true);
  assert.equal((await releases(root).initial(true)).request, a);
  assert.equal(await store.request(), null);
  assert.equal(stale.valid(), false);
  await assert.rejects(stale.accept(), WatchInterrupted);
  assert.equal(await recoverLastRelease(root, b), false);
  assert.equal(await releases(root).skipAutomaticPublish(await store.fingerprint()), true);
  await assert.rejects(publish('B'), WatchInterrupted);
  await edit('C');
  assert.equal(await releases(root).skipAutomaticPublish(await store.fingerprint()), false);
  const fixed = await store.publish(await store.fingerprint());
  assert.equal(await store.request(), fixed);
  await store.accept(fixed);
  assert.equal(await recoverLastRelease(root, b), false);
  assert.equal((await store.initial(true)).request, fixed);
});

test('recovery preserves a newer request and rechecks the fallback snapshot', async t => {
  const { root, store, publish, a } = await fixture(t);
  await store.accept(a);
  const b = await publish('B');
  await store.accept(b);
  const c = await publish('C');
  assert.equal(await recoverLastRelease(root, b), true);
  assert.equal((await store.initial(true)).request, a);
  assert.equal(await store.request(), c);
  await store.accept(c);
  await writeFile(join(root, '.runtime', a, 'bootstrap/desktop-plugin-worker.ts'), '// modified');
  assert.equal(await recoverLastRelease(root, c), false);
  assert.equal((await store.initial(true)).request, c);
  assert.equal(store.isQuarantined(c.slice(0, 64)), false);
});

test('republishing the same content does not evict the last distinct working snapshot', async t => {
  const { root, store, publish, a } = await fixture(t);
  await store.accept(a);
  const b = await publish('B');
  await store.accept(b);
  const duplicate = await publish('B', false);
  await store.accept(duplicate);
  assert.equal(await recoverLastRelease(root, b), false);
  assert.equal(await recoverLastRelease(root, duplicate), true);
  assert.equal((await store.initial(true)).request, a);
  assert.equal(await store.request(), null);
});

test('later rejections cannot clear a crashed version’s quarantine or misdirect rollback', async t => {
  const { root, store, publish, a } = await fixture(t);
  await store.accept(a);
  const b = await publish('B');
  await store.accept(b);
  const c = await publish('C');
  assert.equal(await recoverLastRelease(root, b), true);
  assert.equal(await store.request(), c);
  await store.reject(c);
  assert.equal(await readFile(join(root, '.runtime', 'rejected'), 'utf8'), c);
  assert(await releases(root).skipAutomaticPublish(b.slice(0, 64)));
  await assert.rejects(publish('B'), WatchInterrupted);
  const manual = await publish('B', false);
  await store.accept(manual);
  assert.equal((await store.initial(true)).request, manual);
  // Both snapshots are valid. Only A was ever confirmed as this release's predecessor.
  await writeFile(join(root, '.runtime', 'previous'), c);
  await writeFile(join(root, '.runtime', 'rejected'), '');
  assert.equal(await recoverLastRelease(root, manual), false);
  assert.equal((await store.initial(true)).request, manual);
});

test('losing a repair before selection cannot relaunch a failed worker, even under another watch ID', async t => {
  const { root, home, store, publish, a } = await fixture(t);
  await store.accept(a);
  const duplicate = await publish('A');
  assert.equal(await store.request(), duplicate);
  assert.equal(await store.request(a), null);
  const controller = new AbortController();
  const pipe: DesktopPipe = {
    signal: controller.signal, close: () => controller.abort(),
    async rpc() { throw new Error('No desktop request expected'); },
  };
  try {
    await assert.rejects(createAssistant({ pipe, home }, root, undefined, a).then(app => app.stop()), WatchInterrupted);
    const retry = await publish('A', false);
    assert.equal(await store.request(a), retry);
    await assert.rejects(createAssistant({ pipe, home }, root, undefined, a, duplicate).then(app => app.stop()),
      WatchInterrupted);
    assert.equal((await store.initial(true, a)).request, retry);
  } finally { pipe.close(); }
});

test('a newer request arriving inside the rollback rename survives and cancels recovery', async t => {
  const { root, store, publish, a } = await fixture(t);
  await store.accept(a);
  const b = await publish('B');
  await store.accept(b);
  const ready = join(root, '.runtime', 'ready');
  const oldReady = await readFile(ready);
  const c = await publish('C');
  const nextReady = await readFile(ready);
  await writeFile(ready, oldReady);
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; syncBuiltinESMExports(); });
  fs.rename = async (from, to) => {
    if (to === join(root, '.runtime', 'accepted')) await writeFile(ready, nextReady);
    await rename(from, to);
  };
  syncBuiltinESMExports();
  assert.equal(await recoverLastRelease(root, b), false);
  assert.equal((await store.initial(true)).request, b);
  assert.equal(store.isQuarantined(b.slice(0, 64)), false);
  assert.equal(await store.request(), c);
});

test('a managed installation or an interrupted installer transition cannot be taken over by a crash', async t => {
  const { root, store, publish, a } = await fixture(t);
  await store.accept(a);
  const b = await publish('B');
  await store.accept(b);
  const state = readState(root);
  const file = stateFile(root);
  await mkdir(join(file, '..'), { recursive: true });
  for (const changed of [{ managed: true }, { previous: 'source' }, { pending: { target: 'source' } }, { components: ['cli'] }]) {
    await writeFile(file, JSON.stringify({ ...state, ...changed }));
    assert.equal(await recoverLastRelease(root, b), false);
  }
  await writeFile(file, JSON.stringify(state));
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; syncBuiltinESMExports(); });
  let switched = false;
  fs.rename = async (from, to) => {
    if (!switched && to === join(root, '.runtime', 'accepted')) {
      switched = true;
      await writeFile(file, JSON.stringify({ ...state, epoch: state.epoch + 1 }));
    }
    await rename(from, to);
  };
  syncBuiltinESMExports();
  assert.equal(await recoverLastRelease(root, b), false);
  assert.ok(switched);
  assert.equal((await store.initial(true)).request, b);
  assert.equal(store.isQuarantined(b.slice(0, 64)), false);
});
