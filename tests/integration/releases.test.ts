import { createRequire } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { project, releases } from '../../scripts/local-release-store.ts';
import { watchControl } from '../../scripts/watch-local-updates.ts';
import { Supervisor } from '../../scripts/worker-supervisor.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

test('flat snapshots are not publishable even when the old entry exists', async t => {
  const root = await tempdir(t);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/worker.ts'), 'export {}');
  await assert.rejects(releases(root).fingerprint(), /Missing entry point/);
});

test('only publishes the exact checked revision, never mixes old and new modules', async t => {
  const root = await tempdir(t);
  const src = join(root, 'src/bootstrap');
  await mkdir(src, { recursive: true });
  await writeFile(join(src, 'desktop-plugin-worker.ts'), 'export {}');
  await writeFile(join(src, 'renderer.ts'), '// v1');
  const builds = releases(root);
  const hash = await builds.fingerprint();
  const first = await builds.publish(hash);
  assert.equal(await builds.request(), first);
  const original = await builds.resolve(first);
  assert.ok(original);
  await writeFile(join(src, 'renderer.ts'), '// v2');
  await assert.rejects(builds.publish(hash), /changed/);
  assert.equal(await builds.request(), first);
  const before = await readdir(join(root, '.runtime'));
  await assert.rejects(builds.publish(await builds.fingerprint(), async () => {
    throw new Error('Watch interrupted');
  }), /Watch interrupted/);
  assert.equal(await builds.request(), first);
  assert.deepEqual(await readdir(join(root, '.runtime')), before);
  const second = await builds.publish(await builds.fingerprint());
  assert.notEqual(first, second);
  assert.equal(await readFile(new URL('renderer.ts', original), 'utf8'), '// v1');
  assert.equal(await readFile(new URL('renderer.ts', (await builds.resolve(second))!), 'utf8'), '// v2');
});

test('rejects tampered snapshots and paths and remembers last good build after a rejection', async t => {
  const root = await tempdir(t);
  const src = join(root, 'src/bootstrap');
  await mkdir(src, { recursive: true });
  const file = join(src, 'desktop-plugin-worker.ts');
  await writeFile(file, '// ok');
  const builds = releases(root);
  const first = await builds.publish(await builds.fingerprint());
  await builds.accept(first);
  await writeFile(file, '// failed');
  const candidate = await builds.publish(await builds.fingerprint());
  await builds.reject(candidate);
  assert.equal(await builds.request(), null);
  assert.equal((await releases(root).initial()).request, first);
  await writeFile(join(root, '.runtime', candidate, 'bootstrap/desktop-plugin-worker.ts'), 'changed later');
  assert.equal(await builds.resolve(candidate), null);
  assert.equal(await builds.resolve('../worker.ts'), null);
  await writeFile(join(root, '.runtime', 'ready'), '../../private');
  assert.equal(await builds.request(), null);
  const third = await builds.publish(await builds.fingerprint());
  assert.equal(await builds.request(), third);
});

const bound: Summary = { windows: 1, counts: { bound: 1 } };
const empty: Summary = { windows: 1, counts: { 'no-thread': 1 } };

test('background watch respects an explicit off across legacy host connections', async t => {
  const root = await tempdir(t);
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), 'export {}');
  await mkdir(join(root, '.runtime/p5'), { recursive: true });
  const record = (run: string) => writeFile(join(root, '.runtime/p5/state.json'),
    JSON.stringify({ run, phase: 'connected', heartbeat: Date.now(), summary: bound }));
  const control = watchControl(root);
  const initial = await control.inspect();
  assert.equal(initial.enabled, true);
  assert.equal(initial.watching, false);
  await record('first');
  assert.equal(await control.gate('first', 'first'), 'active');

  await control.disable();
  assert.equal(await control.gate('first', 'first'), 'stop');
  await record('next');
  const reconnected = watchControl(root);
  assert.equal((await reconnected.inspect()).enabled, false);
  assert.equal(await reconnected.gate('next', 'next'), 'stop');

  const token = await reconnected.enable();
  assert.equal((await reconnected.inspect()).enabled, true);
  assert.equal(await reconnected.gate('next', 'next'), 'stop');
  assert.equal(await reconnected.gate('next', token), 'active');
  // On the next launch a current state file wins, even if the old heartbeat is still fresh.
  await mkdir(join(root, '.runtime/desktop-host'));
  const current = join(root, '.runtime/desktop-host/state.json');
  await writeFile(current, JSON.stringify({ run: 'new', phase: 'connected', heartbeat: Date.now(), summary: bound }));
  assert.equal(await reconnected.gate('next', token), 'stop');
  assert.equal(await reconnected.gate('new', token), 'active');
  await writeFile(current, '{}');
  assert.equal(await reconnected.gate('next', token), 'stop');
});

test('default background watch catches pending edits, retries after test repair and stops with its host', async t => {
  const root = await tempdir(t);
  for (const dir of ['scripts', 'tests/unit', 'tests/integration', 'src/bootstrap', 'src/adapters/desktop',
    'src/frontend/shell', 'node_modules/typescript/bin', '.runtime/desktop-host']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  for (const name of ['watch-local-updates.ts', 'publish-local-update.ts', 'local-release-store.ts', 'legacy-desktop.json']) {
    await copyFile(join(project, 'scripts', name), join(root, 'scripts', name));
  }
  const worker = join(root, 'src/bootstrap/desktop-plugin-worker.ts'), check = join(root, 'tests/unit/smoke.test.ts');
  const builds = releases(root), control = watchControl(root);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"types":[],"skipLibCheck":true},"include":["src"]}');
  await writeFile(join(root, 'node_modules/typescript/bin/tsc'),
    'require(' + JSON.stringify(createRequire(import.meta.url).resolve('typescript/bin/tsc')) + ')');
  await writeFile(join(root, 'tests/integration/smoke.test.mjs'), 'export {}');
  await writeFile(join(root, 'tests/integration/smoke.test.ts'), 'export {}');
  await writeFile(check, 'throw Error("test fixture")');
  await writeFile(worker, 'export const value = 1');
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {}');
  const first = await builds.publish(await builds.fingerprint());
  const record = (phase: string, run = 'test') => writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run, phase, release: first.slice(0, 10), heartbeat: Date.now(), summary: bound }));
  await writeFile(worker, 'export const value = 2');
  const token = 'test';
  assert.equal((await control.inspect()).enabled, true);
  await record('paused');
  assert.equal(await control.gate('test', token), 'wait');
  assert.equal(await control.gate('other', token), 'stop');
  await record('connected');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['scripts/publish-local-update.ts', '--watch-connected', 'test', token],
    { cwd: root, env, stdio: 'ignore', windowsHide: true });
  const exit = once(child, 'exit');
  async function until(predicate: () => Promise<boolean>) {
    for (let i = 0; i < 150; i++) {
      if (await predicate()) return;
      await wait(100);
    }
    assert.fail('Watcher timed out');
  }
  try {
    await until(async () => (await control.inspect()).phase === 'check-failed');
    assert.equal(await builds.request(), first);
    await writeFile(check, 'export {}');
    const next = await builds.fingerprint();
    await until(async () => !!(await builds.request())?.startsWith(next));
    await writeFile(worker, 'export const value = 3');
    const latest = await builds.fingerprint();
    await until(async () => !!(await builds.request())?.startsWith(latest));
    await until(async () => (await control.inspect()).phase === 'watching');
    const published = await builds.initial(true);
    assert.equal(published.request, await builds.request());
    assert.ok(published.entry.pathname.endsWith('/bootstrap/desktop-plugin-worker.ts'));
    assert.equal(await readFile(published.entry, 'utf8'), 'export const value = 3');
    await record('connected', 'new-run');
    await until(async () => child.exitCode !== null);
    assert.equal(child.exitCode, 0);
    await control.disable();
    assert.equal(await control.gate('new-run', token), 'stop');
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

function runtime(log: string[], name: string, replies: Summary[] = [], broken = false) {
  return {
    async prepare() { log.push(name + ':prepare'); if (broken) throw new Error('failed'); },
    async tick() { log.push(name + ':tick'); return replies.shift() ?? bound; },
    async pause() { log.push(name + ':pause'); },
    async close() { log.push(name + ':close'); },
  };
}

test('failed candidate initialization does not touch the original runtime', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b', [], true)), 'kept');
  assert.deepEqual(log, ['b:prepare', 'b:close']);
});

test('when the second health check loses the binding, restore the previous worker', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b', [bound, empty])), 'rolled-back');
  assert.deepEqual(log, ['b:prepare', 'a:tick', 'a:pause', 'b:tick', 'b:tick', 'b:close', 'a:tick']);
  await app.stop();
  assert.equal(log.at(-1), 'a:close');
});

test('healthy handover closes the old worker only after two good checks', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b')), 'updated');
  assert.deepEqual(log, ['b:prepare', 'a:tick', 'a:pause', 'b:tick', 'b:tick', 'a:close']);
  await app.stop();
  assert.equal(log.at(-1), 'b:close');
});

test('nested builds hash the runtime template and CSS and omit public preview assets', async t => {
  const root = await tempdir(t);
  for (const dir of ['src/bootstrap', 'src/adapters/desktop', 'src/frontend/metrics', 'src/resource/previews']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), 'export {}');
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {}');
  await writeFile(join(root, 'src/frontend/metrics/metrics-panel.html'), '<div></div>');
  const css = 'frontend/metrics/metrics-panel.css';
  const builds = releases(root);
  await writeFile(join(root, 'src', css), '.panel { display: block }');
  const before = await builds.fingerprint();
  await writeFile(join(root, 'src/resource/previews/public.html'), '<p>preview</p>');
  assert.equal(await builds.fingerprint(), before);
  await writeFile(join(root, 'src', css), '.panel { display: none }');
  await assert.rejects(builds.publish(before), /Source changed/);
  const key = await builds.publish(await builds.fingerprint());
  const entry = await builds.resolve(key);
  assert.ok(entry?.pathname.endsWith('/bootstrap/desktop-plugin-worker.ts'));
  assert.equal((await builds.initial(true)).request, key);
  assert.equal(await readFile(new URL('../' + css, entry!), 'utf8'), '.panel { display: none }');
  await assert.rejects(readFile(new URL('../resource/previews/public.html', entry!)), { code: 'ENOENT' });
  await writeFile(join(root, '.runtime', key, css), 'tampered');
  assert.equal(await builds.resolve(key), null);
});
