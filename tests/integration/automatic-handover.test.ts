import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAssistant } from '../../scripts/desktop-plugin-runtime.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { releases } from '../../scripts/local-release-store.ts';
import { manifestFor } from '../../scripts/release/package.ts';
import { RestoreFailure, Supervisor, workerRuntime } from '../../scripts/worker-supervisor.ts';
import { UpdateCenter } from '../../src/backend/maintenance/center.ts';
import { identify, sha256 } from '../../src/backend/maintenance/feed.ts';
import { begin, directory, folder, locked, readState } from '../../src/backend/maintenance/state.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const ok: Summary = { windows: 2, counts: { bound: 1, 'no-composer': 1 } };
type Reply = { mounted: string[]; summary?: Summary };
const both: Reply = { mounted: ['chat', 'dashboard'] };

function runtime(events: string[], name: string, ...replies: Reply[]) {
  return {
    async prepare() { events.push(name + ':prepare'); },
    async tick(receipts?: Set<string>) {
      events.push(name + ':tick');
      const { mounted, summary } = replies.shift() ?? both;
      for (const id of mounted) receipts?.add(id);
      return summary ?? ok;
    },
    async pause() { events.push(name + ':pause'); },
    async close() { events.push(name + ':close'); },
  };
}

function automatic(events: string[]) {
  return {
    valid: () => true,
    async verifyAutomatic() { events.push('verify'); },
    async accept() { events.push('commit'); },
  };
}

test('automatic handover proves every original settings entry twice, independent of window order', async () => {
  const events: string[] = [];
  const app = new Supervisor(runtime(events, 'old'));
  const next = runtime(events, 'new', { mounted: ['dashboard', 'chat'] });
  assert.equal(await app.replace(next, automatic(events)), 'updated');
  assert.deepEqual(events, ['new:prepare', 'old:tick', 'verify', 'old:pause', 'new:tick', 'new:tick', 'commit', 'old:close']);
});

test('lost, substituted or duplicate window receipts cannot pass an automatic probe', async () => {
  for (const replies of [
    [{ mounted: ['chat'], summary: { windows: 1, counts: { bound: 1 } } }],
    [{ mounted: ['chat', 'chat'] }],
    [{ ...both, summary: { windows: 2, counts: { bound: 1 } } }],
    [{ ...both, summary: { ...ok, split: { switching: 1 } } }],
    [both, { mounted: ['chat', 'another-window'] }],
  ]) {
    const events: string[] = [];
    const app = new Supervisor(runtime(events, 'old'));
    assert.equal(await app.replace(runtime(events, 'new', ...replies), automatic(events)), 'rolled-back');
    assert.ok(!events.includes('commit'));
    assert.equal(events.at(-1), 'old:tick');
  }
});

test('a transient original window loss keeps the watched request retryable for legacy workers', async () => {
  const events: string[] = [];
  const app = new Supervisor(runtime(events, 'old', { mounted: [], summary: { windows: 0, counts: {} } }));
  const candidate = { valid: () => true, async accept() { events.push('commit'); } };
  assert.equal(await app.replace(runtime(events, 'new'), candidate), 'unchanged');
  assert.deepEqual(events, ['new:prepare', 'old:tick', 'new:close']);
  const legacy = runtime(events, 'legacy', { mounted: [] }, { mounted: [] });
  assert.equal(await app.replace(legacy, candidate), 'updated');
  assert.equal(events.at(-1), 'old:close');
});

test('a late cleanup error does not report a rollback after durable acceptance', async () => {
  const events: string[] = [];
  const old = runtime(events, 'old');
  old.close = async () => { throw new Error('late disposal'); };
  const app = new Supervisor(old);
  assert.equal(await app.replace(runtime(events, 'new'), automatic(events)), 'updated');
  assert.equal(events.at(-1), 'commit');
  await app.tick();
  assert.equal(events.at(-1), 'new:tick');
});

test('the last eligibility check runs after prepare and the original worker poll, before any pause', async () => {
  const events: string[] = [];
  const app = new Supervisor(runtime(events, 'old'));
  const candidate = automatic(events);
  candidate.verifyAutomatic = async () => { events.push('busy'); throw new Error('Busy'); };
  assert.equal(await app.replace(runtime(events, 'new'), candidate), 'kept');
  assert.deepEqual(events, ['new:prepare', 'old:tick', 'busy', 'new:close']);
  for (const summary of [{ windows: 0, counts: {} }, { windows: 2, counts: { switching: 1, bound: 1 } }]) {
    events.length = 0;
    const unhealthy = new Supervisor(runtime(events, 'old', { ...both, summary }));
    assert.equal(await unhealthy.replace(runtime(events, 'new'), automatic(events)), 'kept');
    assert.ok(!events.includes('old:pause'));
  }
});

test('a failed recovery never reports rollback, including settings-only and bound-window loss', async () => {
  for (const reply of [
    { mounted: [] as string[], summary: { windows: 0, counts: {} } },
    { mounted: ['chat', 'replacement'] },
    { ...both, summary: { windows: 2, counts: { 'no-composer': 2 } } },
    { ...both, summary: { windows: 2, counts: {}, settingsOnly: 1 } },
  ]) {
    const events: string[] = [];
    const app = new Supervisor(runtime(events, 'old', both, reply));
    await assert.rejects(app.replace(runtime(events, 'new', { mounted: [] }), automatic(events)), RestoreFailure);
  }
  const events: string[] = [];
  const old = runtime(events, 'old', both, { ...both, summary: { windows: 2, counts: {}, settingsOnly: 2 } });
  const app = new Supervisor(old);
  assert.equal(await app.replace(runtime(events, 'new', { mounted: [] }), automatic(events)), 'rolled-back');
});

test('isolated desktop workers verify both settings entries without extra target scans or storing IDs', async t => {
  const home = await tempdir(t);
  const abort = new AbortController();
  const ready = new Set(['window-one', 'window-two']);
  let lists = 0;
  const pipe: DesktopPipe = {
    signal: abort.signal,
    close: () => abort.abort(),
    async rpc<T>(method: string, params?: Record<string, unknown>, session?: string) {
      if (method === 'Target.getTargets') {
        lists++;
        return { targetInfos: ['window-one', 'window-two'].map(targetId => ({
          targetId, type: 'page', url: 'app://fixture/',
        })) } as T;
      }
      if (method === 'Target.attachToTarget') return { sessionId: params?.targetId } as T;
      if (method === 'Target.detachFromTarget') return {} as T;
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://fixture' } } } as T;
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 } as T;
      if (method !== 'Runtime.evaluate' || !params?.contextId) throw new Error('No external observation');
      const source = String(params.expression);
      if (source.endsWith('.waitForChange()')) throw new Error('No live notifications');
      const value = source.endsWith('.sample(true)') ? {
        state: 'no-composer', threadId: null, revision: 1, settingsAvailable: ready.has(session!),
      } : true;
      return { result: { value } } as T;
    },
  };
  const entry = new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url);
  const worker = workerRuntime(entry, { pipe, home });
  t.after(async () => { await worker.close(); pipe.close(); });
  await worker.prepare();
  const receipts = new Set<string>();
  assert.deepEqual(await worker.tick(receipts), { windows: 2, counts: { 'no-composer': 2 } });
  assert.deepEqual(receipts, ready);
  ready.delete('window-two');
  receipts.clear();
  assert.deepEqual(await worker.tick(receipts), { windows: 2, counts: { 'no-composer': 2 } });
  assert.deepEqual(receipts, new Set(), 'an incomplete receipt list is discarded');
  assert.equal(lists, 3, 'one prepare and one normal scan for each tick');
});

async function stageWorker(dir: string, code: string) {
  const module = 'src/bootstrap/desktop-plugin-worker.ts';
  await mkdir(join(dir, 'src/bootstrap'), { recursive: true });
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'scripts/codex-pt.ts'), '// cli');
  await writeFile(join(dir, module), code);
  const store = releases(dir);
  await store.publish(await store.fingerprint());
  return { 'scripts/codex-pt.ts': sha256('// cli'), [module]: sha256(code) };
}

test('a worker advertising pause support must acknowledge the requested desktop mode', async t => {
  const root = await tempdir(t);
  await stageWorker(root, [
    'import { parentPort } from "node:worker_threads";',
    'parentPort.on("message", ({id}) => parentPort.postMessage({',
    '  id, ok:true, supportsSettingsOnly:true, summary:{ windows:1, counts:{bound:1} },',
    '}));',
  ].join('\n'));
  const center = new UpdateCenter(root, async () => assert.fail('No network'), {});
  await center.act('pt:pref:enabled:0:0');
  assert.equal(center.view().preferences?.enabled, false);
  const entry = pathToFileURL(join(root, 'src/bootstrap/desktop-plugin-worker.ts'));
  const worker = workerRuntime(entry, { home: root, port: 0, expectedPath: '/' }, center);
  t.after(async () => { await worker.close(); await center.close(); });
  await worker.prepare();
  await assert.rejects(worker.tick(), /Worker not ready/);
});

test('a manual transition waits through switching and pause but expires during a reconnecting poll', async t => {
  const root = await tempdir(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const code = [
    'import { parentPort } from "node:worker_threads";',
    'parentPort.on("message", ({op,id,settings}) => {',
    '  const paused = !settings.preferences.enabled;',
    '  const pending = settings.phase === "pending";',
    '  const counts = pending ? (paused ? {reconnecting:1} : {bound:1,switching:1}) : (paused ? {} : {bound:2});',
    '  const settingsOnly = paused ? (pending ? 1 : 2) : undefined;',
    '  parentPort.postMessage({id,ok:true,supportsSettingsOnly:true,summary:{windows:2,counts,settingsOnly}});',
    '});',
  ].join('\n');
  await stageWorker(root, code);
  const center = new UpdateCenter(root, async () => assert.fail('No network'), {});
  const app = await createAssistant({ home: root, port: 0, expectedPath: '/' }, root, center);
  t.after(async () => { await app.stop(); await center.close(); });
  await app.start();
  const info = manifestFor(Buffer.from('fixture'), '0.5.1', 'c'.repeat(40), '');
  const files = await stageWorker(directory(root, info.version), code);
  await locked(root, async s => {
    s.packages[info.version] = { info, files };
    begin(root, s, info.version, 'fixture-host');
  });
  const pending = readState(root).pending!;
  assert.equal(await app.update(), 'unchanged');
  assert.deepEqual(readState(root).pending, pending);
  await center.act('pt:pref:enabled:0:0');
  assert.equal(await app.update(), 'unchanged');
  assert.equal((await app.tick()).settingsOnly, 1);
  now = pending.until - 1;
  const view = center.view.bind(center);
  t.mock.method(center, 'view', () => { now++; return view(); });
  await app.update();
  assert.equal(readState(root).pending, undefined);
  assert.equal(readState(root).active, 'source');
  assert.equal((await app.tick()).settingsOnly, 2);
  assert.equal(center.view().preferences?.enabled, false);
});

for (const scenario of ['healthy', 'candidate disconnected', 'bad mount', 'consent withdrawn', 'original window lost']) {
  test('automatic handover across isolated workers and durable activation: ' + scenario, async t => {
    const root = await tempdir(t);
    const run = 'fixture-host';
    const status = join(root, '.runtime', 'desktop-host');
    await mkdir(status, { recursive: true });
    await writeFile(join(status, 'state.json'), JSON.stringify({ run, phase: 'connected', heartbeat: Date.now() }));
    const from = '0.5.0', to = '0.5.1';
    await locked(root, async s => {
      s.active = from;
      for (const version of [from, to]) {
        const code = [
          'import { parentPort } from "node:worker_threads";',
          'let ticks = 0;',
          'parentPort.on("message", ({ op, id, verifyMounts }) => {',
          '  if (op === "tick") ticks++;',
          '  const windows = ' + (version === from && scenario === 'original window lost') + ' && ticks === 2 ? 0 : 1;',
          '  parentPort.postMessage({id, ok:true, supportsSettingsOnly:true,',
          '    mounted: verifyMounts && windows && ' + !(version === to && scenario === 'bad mount') +
          ' ? ["original-window"] : [],',
          '    summary: {windows, counts:{bound:windows}}});',
          '  if (' + (version === to && scenario === 'candidate disconnected') + ' && ticks === 2)',
          '    parentPort.postMessage({disconnected:true});',
          '});',
        ].join('\n');
        const files = await stageWorker(directory(root, version), code);
        const info = manifestFor(Buffer.from('fixture'), version, 'c'.repeat(40), '');
        s.packages[version] = { files, info };
      }
    });
    const center = new UpdateCenter(root, async () => assert.fail('No network'), { run });
    const app = await createAssistant({ home: root, port: 0, expectedPath: '/' }, root, center);
    t.after(async () => { await app.stop(); await center.close(); });
    await app.start();
    await locked(root, async s => {
      begin(root, s, to, run);
      s.pending!.automatic = true;
    });
    // Isolate the supervisor from the idle monitor. The two earlier checks
    // pass, then a disconnect or revocation races the final approval.
    let granted = true, checks = 0;
    t.mock.method(center.desktop!, 'valid', () => granted);
    center.desktop!.interrupted = () => !granted;
    t.mock.method(center.desktop!, 'verify', async () => {
      if (++checks === 3 && scenario === 'consent withdrawn') queueMicrotask(() => { granted = false; });
    });
    const result = await app.update();
    const state = readState(root);
    assert.equal(state.pending, undefined);
    if (scenario === 'healthy') {
      assert.equal(result, 'updated');
      assert.equal(state.active, to);
      assert.equal(checks, 3);
    } else {
      assert.notEqual(result, 'updated');
      assert.equal(state.active, from);
      const failed = join(folder(root), 'failed-auto-update');
      if (scenario === 'candidate disconnected' || scenario === 'bad mount') {
        if (scenario === 'bad mount') assert.equal(result, 'rolled-back');
        assert.equal(await readFile(failed, 'utf8'), identify(state.packages[to]!.info));
        assert.match(state.failure!, /保留原版本/);
      } else {
        await assert.rejects(readFile(failed), { code: 'ENOENT' });
        assert.equal(state.failure, undefined);
      }
    }
    assert.equal((await app.tick()).counts.bound, 1);
  });
}

test('a failed recovery is persisted separately when a staged worker cannot mount', async t => {
  const root = await tempdir(t);
  const connection = { home: root, port: 0, expectedPath: '/' };
  async function stage(dir: string, broken: boolean) {
    const code = [
      'import {parentPort} from "node:worker_threads";',
      'let paused = false;',
      'parentPort.on("message",({op,id})=>{',
      '  if (op === "pause") paused = true;',
      '  const windows = paused || ' + broken + ' ? 0 : 1;',
      '  parentPort.postMessage({id, ok:true, supportsSettingsOnly:true,',
      '    summary:{windows, counts:{bound:windows}}});',
      '});',
    ].join('\n');
    return stageWorker(dir, code);
  }
  await stage(root, false);
  const center = new UpdateCenter(root, async () => assert.fail('No network'));
  const app = await createAssistant(connection, root, center);
  t.after(() => app.stop());
  await app.start();
  const files = await stage(directory(root, '0.5.1'), true);
  await locked(root, async s => {
    const info = manifestFor(Buffer.from('fixture'), '0.5.1', 'c'.repeat(40), '');
    s.packages[info.version] = { info, files };
    begin(root, s, info.version, 'test');
  });
  await assert.rejects(app.update(), RestoreFailure);
  const state = readState(root);
  assert.equal(state.active, 'source');
  assert.equal(state.pending, undefined);
  assert.match(state.failure!, /恢复失败/);
  assert.doesNotMatch(state.failure!, /已保留/);
});
