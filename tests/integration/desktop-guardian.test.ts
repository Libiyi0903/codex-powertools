import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { recordFault } from '../../scripts/desktop-faults.ts';
import { guardDesktop } from '../../scripts/desktop-guardian.ts';
import { controls, runHost } from '../../scripts/desktop-plugin-host.ts';
import { desktopPipe } from '../../scripts/desktop-pipe.ts';
import { workerRuntime } from '../../scripts/worker-supervisor.ts';
import { releases, project } from '../../scripts/local-release-store.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function until(test: () => boolean, label: string) {
  const end = Date.now() + 10000;
  while (!test()) {
    if (Date.now() > end) assert.fail('Timeout: ' + label);
    await wait(25);
  }
}

// No desktop app or real account. Real service processes and workers exchange
// production messages with a fake client whose lifetime only the test owns.
async function fixture(t: TestContext) {
  const outer = await tempdir(t);
  const id = randomUUID().replaceAll('-', '');
  const dir = join(outer, 'codex-powertools-recovery-' + id);
  const root = join(dir, 'copy'), home = join(dir, 'fixture-home');
  await mkdir(home, { recursive: true });
  await writeFile(join(dir, 'owner.txt'), id);
  const io = controls(root);
  await io.initialize();
  const log = join(dirname(io.state), 'failures.jsonl');
  const client = Object.assign(new EventEmitter(), { pid: 99, exitCode: null, signalCode: null, ref() {} });
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  const pages = new Set(['primary']);
  const wire: string[] = [];
  const sessions = new Map<string, string>();
  const receive = (msg: object) => rx.write(JSON.stringify(msg) + '\0');
  tx.on('data', buf => {
    const { id, method, params, sessionId } = JSON.parse(buf.toString().slice(0, -1));
    wire.push(method);
    const reply = (result: unknown) => receive({ id, sessionId, result });
    if (method === 'Browser.getVersion') return reply({ protocolVersion: '1.3' });
    if (method === 'Target.getTargets') return reply({ targetInfos: [...pages].map(targetId => ({
      type: 'page', url: 'app://fixture/index.html', targetId,
    })) });
    if (method === 'Target.attachToTarget') {
      const key = 'attached-' + id;
      sessions.set(params.targetId, key);
      return reply({ sessionId: key });
    }
    if (method === 'Target.detachFromTarget' || method === 'Page.bringToFront') return reply({});
    if (method === 'Page.getFrameTree') return reply({ frameTree: { frame: { id: 'f', url: 'app://fixture/' } } });
    if (method === 'Page.createIsolatedWorld') return reply({ executionContextId: 1 });
    if (method === 'Runtime.evaluate' && params.contextId) {
      const expr = params.expression;
      if (expr.endsWith('.waitForChange()')) return receive({ id, sessionId, error: { code: -1 } });
      return reply({ result: { value: expr.endsWith('.sample()')
        ? { state: 'no-composer', threadId: null, revision: 1 } : true } });
    }
    receive({ id, sessionId, error: { code: -1 } });
  });
  let current = io;
  const phases: string[] = [];
  let running: Promise<void> | undefined;
  async function launch(source: string) {
    const service = join(dir, 'service.mjs');
    await writeFile(service, source);
    const args = [io.run];
    running = guardDesktop(client as unknown as ChildProcess, pipe, root, pathToFileURL(service), args, async phase => {
      if (phase === 'starting') {
        current = controls(root);
        args[0] = current.run;
      }
      await current.record({ phase });
      phases.push(phase);
    });
  }
  function state() {
    try { return JSON.parse(readFileSync(io.state, 'utf8')); } catch { return {}; }
  }
  async function exit() {
    client.emit('exit', 0);
    await running;
    pipe.close();
  }
  t.after(exit);
  return { dir, home, root, io, log, pipe, tx, rx, wire, client, phases, launch, exit, state, pages, sessions, receive };
}

test('two windows, accepted worker crash, failed re-prepare and service loss keep one physical pipe', async t => {
  const f = await fixture(t);
  const { root, dir, home, state, phases } = f;
  await cp(join(project, 'src'), join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const builds = releases(root);
  const publish = async () => builds.publish(await builds.fingerprint());
  const a = await publish();
  const service = new URL('../desktop/recovery-service.mjs', import.meta.url);
  await f.launch(`
    process.chdir(${JSON.stringify(dir)});
    process.env.PT_RECOVERY_ID = ${JSON.stringify(dir.slice(-32))};
    process.env.CODEX_HOME = ${JSON.stringify(join(dir, 'user', '.codex'))};
    await import(${JSON.stringify(service.href)});
  `);
  const mounted = (key: string, n = 1) => {
    const s = state();
    return s.phase === 'connected' && s.release === key.slice(0, 10) && s.summary.counts['no-composer'] === n;
  };
  await until(() => mounted(a), 'initial mount');
  f.pages.add('secondary');
  await until(() => mounted(a, 2), 'secondary mount');
  const primary = f.sessions.get('primary');
  f.pages.delete('secondary');
  f.receive({ method: 'Target.detachedFromTarget', params: { sessionId: f.sessions.get('secondary') } });
  await until(() => mounted(a), 'secondary closed');
  assert.equal(f.sessions.get('primary'), primary);
  assert.deepEqual(phases, []);
  await appendFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), '\n// second checked revision\n');
  const b = await publish();
  await until(() => mounted(b), 'handover to B');
  assert.equal((await builds.initial(true)).request, b);
  await writeFile(join(home, 'armed'), b);
  await until(() => existsSync(join(home, 'armed.blocked')) && mounted(a), 'return to A');
  assert(existsSync(join(home, 'armed.crash')));
  assert.equal(state().update, 'rolled-back');
  assert.equal((await builds.initial(true)).request, a);
  assert(await builds.skipAutomaticPublish(b.slice(0, 64)));
  assert.deepEqual(phases, []);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const run = state().run;
    await writeFile(join(home, run), '', { flag: 'wx' });
    await until(() => attempt === 3 ? state().phase === 'protected' : state().run !== run && mounted(a),
      'service failure ' + attempt);
    assert(!f.tx.destroyed && !f.rx.destroyed && !f.pipe.signal.aborted);
  }
  assert.deepEqual(phases, ['starting', 'starting', 'protected']);
  const reasons = (await readFile(f.log, 'utf8')).trim().split('\n').map(row => JSON.parse(row).reason);
  assert.deepEqual(reasons, ['worker-exit', 'worker-exit', 'worker-exit', 'rollback', 'exit', 'exit', 'exit', 'suspended']);
  await f.exit();
  assert.equal(phases.at(-1), 'client-closed');
  assert(f.tx.destroyed && f.rx.destroyed);
});

test('pause survives a service crash and stopping the plugin is not a client exit', async t => {
  const f = await fixture(t);
  await f.launch(`
    if (process.argv[3] === 'active') process.send({ mode: 'paused' }, () => process.exit(17));
    else if (process.argv[3] === 'paused') process.send({ stopped: true }, () => process.exit(0));
    else process.exit(2);
  `);
  f.client.emit('error', new Error('process still live'));
  await until(() => f.phases.includes('stopped'), 'intentional stop');
  assert.deepEqual(f.phases, ['starting', 'stopped']);
  assert.deepEqual(await f.pipe.rpc('Browser.getVersion'), { protocolVersion: '1.3' });
  assert(!f.tx.destroyed && !f.rx.destroyed);
});

test('only the attached page can be focused and a crash during Stop cannot undo it', async t => {
  const f = await fixture(t);
  const entry = new URL('../../scripts/desktop-service.ts', import.meta.url);
  await writeFile(f.io.command, JSON.stringify({ run: f.io.run, action: 'stop' }));
  await f.launch(`
    import { serviceControls, serviceConnection } from ${JSON.stringify(entry.href)};
    const pipe = serviceConnection();
    try { await pipe.rpc('Page.bringToFront', {}, 'other'); process.exit(1); } catch {}
    const {sessionId} = await pipe.rpc('Target.attachToTarget', {targetId:'primary', flatten:true});
    await pipe.rpc('Page.bringToFront', {}, sessionId);
    const io = serviceControls(${JSON.stringify(f.root)}, process.argv[2]);
    if (await io.next() !== 'stop') process.exit(2);
    process.exit(23);
  `);
  await until(() => f.phases.includes('stopped'), 'remember Stop');
  assert.deepEqual(f.phases, ['stopped']);
  assert.deepEqual(f.wire, ['Target.attachToTarget', 'Page.bringToFront', 'Target.detachFromTarget']);
  assert(!f.tx.destroyed && !f.rx.destroyed);
});

test('the guardian passes a blocked revision to the replacement service without rerunning it', async t => {
  const f = await fixture(t);
  const service = new URL('../../scripts/desktop-service.ts', import.meta.url);
  const host = new URL('../../scripts/desktop-plugin-host.ts', import.meta.url);
  const token = 'wait:' + 'a'.repeat(64) + '-1234abcd';
  await f.launch(`
    import { serviceControls, serviceConnection } from ${JSON.stringify(service.href)};
    import { runHost } from ${JSON.stringify(host.href)};
    const io = serviceControls(${JSON.stringify(f.root)}, process.argv[2]);
    if (process.argv[3] === 'active') {
      await io.remember(${JSON.stringify(token)});
      process.exit(73);
    }
    if (process.argv[3] !== ${JSON.stringify(token)}) process.exit(1);
    await runHost(serviceConnection(), io, io.root, ${JSON.stringify(f.home)}, 15, undefined, undefined, process.argv[3]);
    process.exit(0);
  `);
  await until(() => f.state().recovery?.result === 'retrying', 'waiting for repair');
  const run = f.state().run;
  assert.notEqual(run, f.io.run);
  await wait(180);
  assert.equal(f.state().phase, 'starting');
  assert(!existsSync(join(dirname(f.io.state), 'recovery.json')));
  assert(!JSON.stringify(f.state()).includes(token));
  await writeFile(f.io.command, JSON.stringify({ run, action: 'stop' }));
  await until(() => f.phases.includes('stopped'), 'stop during repair');
  assert.deepEqual(f.phases, ['starting', 'stopped']);
  assert(!f.pipe.signal.aborted);
});

test('a malformed frame stops decoding and leaves both live handles intact', async t => {
  const f = await fixture(t);
  await f.launch('setInterval(() => {}, 500); process.on("disconnect", () => process.exit());');
  f.rx.write('{malformed\0');
  await until(() => f.phases.includes('protected'), 'quarantine');
  assert(f.pipe.signal.aborted);
  assert(!f.tx.destroyed && !f.rx.destroyed);
  assert.equal(JSON.parse(await readFile(f.log, 'utf8')).stage, 'transport');
});

test('worker startup cannot attach, evaluate, close a window or run a test before handover', async t => {
  const f = await fixture(t);
  const entry = join(f.root, 'probe.mjs');
  await writeFile(entry, `
    import { parentPort, workerData } from 'node:worker_threads';
    const port = workerData.channel;
    parentPort.on('message', async ({ id, op }) => {
      if (op !== 'prepare') return parentPort.postMessage({ id, ok: true });
      const rpc = method => new Promise(resolve => {
        port.once('message', reply => resolve(reply.value));
        port.postMessage({ method, id: 42, params: {} });
      });
      const targets = await rpc('Target.getTargets');
      const denied = ['Target.attachToTarget', 'Runtime.evaluate', 'Target.closeTarget', 'Browser.close'];
      for (const method of denied) if (await rpc(method)) throw Error('unexpected grant');
      parentPort.postMessage({ id, ok: targets.targetInfos.length === 1 });
    });
  `);
  const worker = workerRuntime(pathToFileURL(entry), { pipe: f.pipe, home: f.home });
  try { await worker.prepare(); } finally { await worker.close(); }
  assert.deepEqual(f.wire, ['Target.getTargets']);
});

test('no usable previous release suspends the worker and Resume reuses the connection', async t => {
  const f = await fixture(t);
  const { root, io, home } = f;
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  await mkdir(join(root, 'src/adapters/desktop'), { recursive: true });
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {};');
  await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), `
    import { parentPort } from 'node:worker_threads';
    import { existsSync } from 'node:fs';
    if (!existsSync(${JSON.stringify(join(home, 'fixed'))})) throw Error('private path, draft and secret');
    parentPort.on('message', ({ id }) => parentPort.postMessage({ id, ok: true, summary: { windows: 1, counts: { bound: 1 } } }));
  `);
  const store = releases(root);
  await store.publish(await store.fingerprint());
  const steps: string[] = [];
  const timer = setTimeout(f.pipe.close, 10000);
  try {
    await runHost(f.pipe, {
      ...io,
      async record(state) {
        await io.record(state);
        steps.push(state.update ?? state.phase);
      },
      async next() {
        if (steps.includes('connected')) return 'stop';
        if (steps.includes('suspended')) {
          await writeFile(join(home, 'fixed'), '');
          return 'resume';
        }
      },
    }, root, home, 15);
  } finally { clearTimeout(timer); }
  assert.deepEqual(steps, ['starting', 'starting', 'starting', 'suspended', 'connected', 'stopped']);
  assert(!f.pipe.signal.aborted);
  const rows = (await readFile(f.log, 'utf8')).trim().split('\n');
  assert.equal(rows.length, 5);
  assert.equal(JSON.parse(rows[3]!).reason, 'suspended');
  assert.equal(JSON.parse(rows[4]!).reason, 'restarted');
  assert(!rows.join('').includes('private'));
  assert.equal(JSON.parse(rows[2]!).attempts, 3);
});

test('an interrupted exchange never steals another writer’s lock or closes the desktop', async t => {
  const f = await fixture(t);
  const lock = join(f.root, '.runtime', 'release.lock');
  await mkdir(lock);
  const marker = join(lock, 'writer');
  await writeFile(marker, 'held');
  let sawFailure = false;
  const timeout = setTimeout(f.pipe.close, 6000);
  try {
    await runHost(f.pipe, {
      ...f.io,
      async record(state) {
        await f.io.record(state);
        if (state.phase === 'starting' && state.recovery?.stage === 'selection') sawFailure = true;
      },
      async next() { if (sawFailure) return 'stop'; },
    }, f.root, f.home, 25);
  } finally { clearTimeout(timeout); }
  assert(sawFailure);
  assert.equal(f.state().phase, 'stopped');
  assert.equal(await readFile(marker, 'utf8'), 'held');
  assert.deepEqual(await f.pipe.rpc('Browser.getVersion'), { protocolVersion: '1.3' });
  assert(!f.tx.destroyed && !f.rx.destroyed);
});

test('failure records rotate, omit arbitrary release text and tolerate unavailable storage', async t => {
  const f = await fixture(t);
  await writeFile(f.log, 'x'.repeat(65536));
  await recordFault(f.root, 'tick', 'worker-timeout', 1, 'private text');
  assert.equal((await readFile(f.log + '.previous', 'utf8')).length, 65536);
  const row = JSON.parse(await readFile(f.log, 'utf8'));
  assert.deepEqual(Object.keys(row).sort(), ['at', 'attempts', 'reason', 'stage']);
  await recordFault(join(f.root, 'missing'), 'host', 'exit', 2);
});

test('an unresponsive worker times out without closing the client pipe', async t => {
  const f = await fixture(t);
  const entry = join(f.root, 'stuck.mjs');
  await writeFile(entry, 'setInterval(() => {}, 1000);');
  const worker = workerRuntime(pathToFileURL(entry), { pipe: f.pipe, home: f.home });
  try {
    await assert.rejects(worker.prepare(), { operation: 'prepare', reason: 'worker-timeout' });
    assert(!worker.alive());
    assert(!f.tx.destroyed && !f.rx.destroyed && !f.pipe.signal.aborted);
    assert.deepEqual(await f.pipe.rpc('Browser.getVersion'), { protocolVersion: '1.3' });
  } finally { await worker.close(); }
});

test('a service cannot forward a client shutdown command even after mounting', async t => {
  const f = await fixture(t);
  await f.launch(`
    process.on('disconnect', () => process.exit(19));
    process.send({ id: 42, method: 'Browser.close', params: {} });
  `);
  await until(() => f.phases.includes('protected'), 'forbidden call');
  assert.deepEqual(f.wire, []);
  assert(!f.tx.destroyed && !f.rx.destroyed && !f.pipe.signal.aborted);
});
