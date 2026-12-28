import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { project, releases } from '../../scripts/local-release-store.ts';
import { watchControl } from '../../scripts/watch-local-updates.ts';
import { Supervisor } from '../../scripts/worker-supervisor.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { gitAt, makeRepo } from '../fixtures/git-fixtures.ts';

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

test('watch requires the exact local biyi branch of this worktree and pauses during checkout', async t => {
  const root = await tempdir(t), linked = join(root, 'linked checkout');
  const gate = watchControl(root).gate;
  assert.equal(await gate(), 'branch-paused');
  const git = await makeRepo(root);
  assert.equal(await gate(), 'branch-paused');
  git('switch', '-c', 'dev');
  assert.equal(await gate(), 'branch-paused');
  git('switch', '-c', 'feature/biyi');
  assert.equal(await gate(), 'branch-paused');
  git('switch', '-c', 'biyi');
  assert.equal(await gate(), 'active');
  await mkdir(join(root, 'nested'));
  assert.equal(await watchControl(join(root, 'nested')).gate(), 'branch-paused');
  for (const file of ['index.lock', 'HEAD.lock']) {
    const lock = join(root, '.git', file);
    await writeFile(lock, '', { flag: 'wx' });
    assert.equal(await gate(), 'branch-paused');
    await unlink(lock);
    assert.equal(await gate(), 'active');
  }
  git('switch', '--detach');
  assert.equal(await gate(), 'branch-paused');
  git('worktree', 'add', linked, 'biyi');
  assert.equal(await watchControl(linked).gate(), 'active');
  gitAt(linked, 'switch', 'main');
  assert.equal(await watchControl(linked).gate(), 'branch-paused');
});

test('background watch respects an explicit off across legacy host connections', async t => {
  const root = await tempdir(t);
  gitAt(root, 'init', '--initial-branch=biyi');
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
  assert.match(token, /^biyi:/);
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

async function watchFixture(t: TestContext) {
  const root = await tempdir(t);
  const git = await makeRepo(root);
  git('branch', 'biyi');
  git('branch', 'dev');
  for (const dir of ['scripts', 'tests/unit', 'tests/integration', 'src/bootstrap', 'src/adapters/desktop',
    'src/frontend/shell', 'src/backend/maintenance', 'node_modules/typescript/bin', '.runtime/desktop-host']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  for (const name of ['watch-branch.ts', 'watch-local-updates.ts', 'publish-local-update.ts', 'local-release-store.ts', 'legacy-desktop.json']) {
    await copyFile(join(project, 'scripts', name), join(root, 'scripts', name));
  }
  const maintenance = 'src/backend/maintenance';
  for (const name of ['watch-branch.ts', 'local-release-store.ts']) {
    await copyFile(join(project, maintenance, name), join(root, maintenance, name));
  }
  const worker = join(root, 'src/bootstrap/desktop-plugin-worker.ts'), check = join(root, 'tests/unit/smoke.test.ts');
  const builds = releases(root), control = watchControl(root);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  // This tiny fixture ships the watcher dependencies without installing @types/node.
  await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { types: [], skipLibCheck: true }, include: ['src'], exclude: [maintenance],
  }));
  await writeFile(join(root, 'node_modules/typescript/bin/tsc'),
    'require(' + JSON.stringify(createRequire(import.meta.url).resolve('typescript/bin/tsc')) + ')');
  await writeFile(join(root, 'tests/integration/smoke.test.mjs'), 'export {}');
  await writeFile(join(root, 'tests/integration/smoke.test.ts'), 'export {}');
  await writeFile(check, 'export {}');
  await writeFile(worker, 'export const value = 1');
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {}');
  const first = await builds.publish(await builds.fingerprint());
  await writeFile(worker, 'export const value = 2');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const options = { cwd: root, env, windowsHide: true };
  return { root, git, worker, check, builds, control, first, options };
}

async function until(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await wait(100);
  }
  assert.fail('Watcher timed out');
}

test('foreground watch waits on dev, manual update still works and biyi resumes automatically', async t => {
  const { git, builds, worker, first, options } = await watchFixture(t);
  git('switch', 'dev');
  const script = 'scripts/publish-local-update.ts';
  const child = spawn(process.execPath, [script, '--watch'], options);
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  try {
    await until(async () => output.includes('自动热更新已暂停'));
    assert.equal(await builds.request(), first);
    const manual = spawnSync(process.execPath, [script], { ...options, encoding: 'utf8' });
    assert.equal(manual.status, 0, manual.stderr);
    assert.ok((await builds.request())?.startsWith(await builds.fingerprint()));
    assert.doesNotMatch(output, /已发布/);
    await writeFile(worker, 'export const value = 3');
    git('switch', 'biyi');
    await until(async () => output.includes('已发布'));
    assert.ok((await builds.request())?.startsWith(await builds.fingerprint()));
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('heartbeat collisions retry without false checks, leaking temp files or bypassing the gate', async t => {
  const { root, git, builds, control, first, options } = await watchFixture(t);
  git('switch', 'dev');
  await writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run: 'test', phase: 'connected', heartbeat: Date.now(), summary: bound }));
  // Inject Windows sharing errors in this child only, also on non-Windows CI.
  await writeFile(join(root, 'collision.mjs'), `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.rename;
    let first = true;
    fs.rename = async (src, dst) => {
      if (basename(dst) === 'watch.json') {
        const { phase } = JSON.parse(await fs.readFile(src, 'utf8'));
        await fs.appendFile('attempts', phase + '\\n');
        if (phase === 'checking') {
          await fs.writeFile('.runtime/watch.enabled', 'off');
          throw Object.assign(Error('persistent'), { code: 'EBUSY' });
        }
        if (first) {
          first = false;
          throw Object.assign(Error('transient'), { code: 'EPERM' });
        }
      }
      return rename(src, dst);
    };
    syncBuiltinESMExports();
  `);
  await writeFile(join(root, 'node_modules/typescript/bin/tsc'), "require('node:fs').writeFileSync('ran-tsc', '')");
  const child = spawn(process.execPath, ['--import', './collision.mjs', 'scripts/publish-local-update.ts',
    '--watch-connected', 'test', 'test'], { ...options, stdio: 'ignore' });
  const exit = once(child, 'exit');
  try {
    await until(async () => (await control.inspect()).phase === 'branch-paused');
    git('switch', 'biyi');
    await until(async () => child.exitCode !== null);
    assert.equal(child.exitCode, 0);
    const attempts = (await readFile(join(root, 'attempts'), 'utf8')).trim().split('\n');
    assert.deepEqual(attempts, ['branch-paused', 'branch-paused', 'checking', 'checking', 'checking', 'checking']);
    assert.equal((await readdir(root)).includes('ran-tsc'), false);
    assert.equal((await readdir(join(root, '.runtime'))).some(name => name.endsWith('.tmp')), false);
    assert.equal(await builds.request(), first);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('watch and manual publication isolate desktop probes; watched rejection waits for different bytes', async t => {
  const { root, git, worker, first, builds, control, options } = await watchFixture(t);
  git('switch', 'biyi');
  await writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run: 'test', phase: 'connected', heartbeat: Date.now(), summary: bound }));
  const rejected = await builds.publish(await builds.fingerprint(), async () => {});
  await builds.reject(rejected);
  const probe = '// @powertools-isolated-only\nexport const value = 3';
  await writeFile(worker, probe);
  const script = 'scripts/publish-local-update.ts';
  const manual = spawnSync(process.execPath, [script], { ...options, encoding: 'utf8' });
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /检测到桌面测试代码/);
  const child = spawn(process.execPath, [script, '--watch-connected', 'test', 'test'], { ...options, stdio: 'ignore' });
  const exit = once(child, 'exit');
  try {
    await until(async () => (await control.inspect()).phase === 'isolated-source');
    await writeFile(worker, 'export const value = 2');
    await until(async () => (await control.inspect()).phase === 'rejected');
    assert.equal(await readFile(join(root, '.runtime/ready'), 'utf8'), 'biyi:' + rejected);
    await writeFile(worker, 'export const value = 3');
    await until(async () => (await control.inspect()).phase === 'watching');
    const next = await builds.request();
    assert.ok(next?.startsWith(await builds.fingerprint()));
    assert.notEqual(next, first);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('only a live recovering source host can receive a repair before its next successful mount', async t => {
  const { root, git, builds, control, first, options } = await watchFixture(t);
  git('switch', 'biyi');
  const record = async (phase: string, stage: string) => {
    await writeFile(join(root, '.runtime/desktop-host/state.json'), JSON.stringify({
      run: 'retry', phase, heartbeat: Date.now(), recovery: { result: 'retrying', stage },
    }));
  };
  await record('paused', 'start');
  assert.equal(await control.gate('retry', 'retry'), 'wait');
  await writeFile(join(root, '.runtime/desktop-host/state.json'), JSON.stringify({
    run: 'retry', phase: 'paused', update: 'suspended', heartbeat: Date.now(),
    recovery: { result: 'retrying', stage: 'start', waitingForFix: true },
  }));
  assert.equal(await control.gate('retry', 'retry'), 'active');
  await record('starting', 'desktop');
  assert.equal(await control.gate('retry', 'retry'), 'wait');
  await record('starting', 'start');
  assert.equal(await control.gate('retry', 'retry'), 'active');
  assert.equal(await control.gate('stale', 'stale'), 'stop');
  git('switch', 'dev');
  assert.equal(await control.gate('retry', 'retry'), 'branch-paused');
  git('switch', 'biyi');
  const child = spawn(process.execPath, ['scripts/publish-local-update.ts', '--watch-connected', 'retry', 'retry'], options);
  const exit = once(child, 'exit');
  try {
    await until(async () => !!(await builds.request())?.startsWith(await builds.fingerprint()));
    assert.notEqual(await builds.request(), first);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('a real type error reports check-failed and blocks publication until repaired', async t => {
  const { root, git, worker, builds, control, first, options } = await watchFixture(t);
  git('switch', 'biyi');
  await writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run: 'test', phase: 'connected', heartbeat: Date.now(), summary: bound }));
  await writeFile(worker, 'export const value: number = "bad"');
  const child = spawn(process.execPath, ['scripts/publish-local-update.ts', '--watch-connected', 'test', 'test'], options);
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  try {
    await until(async () => (await control.inspect()).phase === 'check-failed' && output.includes('TS2322'));
    const error = (await control.inspect()).failure;
    assert.equal(error?.check, 'tsc');
    assert.deepEqual(error?.failures, ['TS2322']);
    assert.equal(await builds.request(), first);
    await writeFile(worker, 'export const value: number = 2');
    const fixed = await builds.fingerprint();
    await until(async () => !!(await builds.request())?.startsWith(fixed));
    await until(async () => (await control.inspect()).phase === 'watching');
    assert.equal((await control.inspect()).failure, undefined);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('a manual recheck of the same bytes clears the cached failure without an automatic retry', async t => {
  const { root, git, check, builds, control, first, options } = await watchFixture(t);
  git('switch', 'biyi');
  await writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run: 'test', phase: 'connected', heartbeat: Date.now(), summary: bound }));
  await writeFile(check, `
    import { appendFileSync, existsSync } from 'node:fs';
    appendFileSync('checks', 'x');
    if (!existsSync('recovered')) throw Error('private test output');
  `);
  const script = 'scripts/publish-local-update.ts';
  const child = spawn(process.execPath, [script, '--watch-connected', 'test', 'test'], { ...options, stdio: 'ignore' });
  const exit = once(child, 'exit');
  try {
    await until(async () => (await control.inspect()).phase === 'check-failed');
    assert.deepEqual((await control.inspect()).failure,
      { check: 'tests', exitCode: 1, failures: ['tests/unit/smoke.test.ts:1'] });
    assert.doesNotMatch(await readFile(join(root, '.runtime/watch.json'), 'utf8'), /private test output/);
    assert.equal(await builds.request(), first);
    // This marker simulates a transient fault. It is not a watched input.
    await writeFile(join(root, 'recovered'), '');
    const manual = spawnSync(process.execPath, [script], { ...options, encoding: 'utf8' });
    assert.equal(manual.status, 0, manual.stderr);
    await until(async () => (await control.inspect()).phase === 'watching');
    assert.equal((await control.inspect()).failure, undefined);
    const key = await builds.request();
    assert.ok(key?.startsWith(await builds.fingerprint()));
    assert.equal(await readFile(join(root, '.runtime/ready'), 'utf8'), key);
    assert.equal(await readFile(join(root, 'checks'), 'utf8'), 'xx');
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

test('background watch pauses off biyi, retries after test repair and stops with its host', async t => {
  const { root, git, worker, check, builds, control, first, options } = await watchFixture(t);
  await writeFile(check, 'throw Error("test fixture")');
  const record = (phase: string, run = 'test') => writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run, phase, release: first.slice(0, 10), heartbeat: Date.now(), summary: bound }));
  const token = 'test';
  assert.equal((await control.inspect()).enabled, true);
  await record('paused');
  assert.equal(await control.gate('test', token), 'wait');
  assert.equal(await control.gate('other', token), 'stop');
  await record('connected');
  const child = spawn(process.execPath, ['scripts/publish-local-update.ts', '--watch-connected', 'test', token],
    { ...options, stdio: 'ignore' });
  const exit = once(child, 'exit');
  try {
    await until(async () => (await control.inspect()).phase === 'branch-paused');
    assert.equal((await control.inspect()).watching, false);
    assert.equal(await builds.request(), first);
    git('switch', 'biyi');
    await until(async () => (await control.inspect()).phase === 'check-failed');
    assert.equal(await builds.request(), first);
    await writeFile(check, 'export {}');
    const next = await builds.fingerprint();
    await until(async () => !!(await builds.request())?.startsWith(next));
    // Hold the test process open until the parent has actually switched away.
    const current = await builds.request();
    await writeFile(check, `
      import { existsSync, writeFileSync } from 'node:fs';
      import { setTimeout as wait } from 'node:timers/promises';
      writeFileSync('checking', '');
      for (let i = 0; i < 300 && existsSync('checking'); i++) await wait(50);
    `);
    await writeFile(worker, 'export const value = 3');
    const marker = join(root, 'checking');
    await until(async () => (await readdir(root)).includes('checking'));
    git('switch', 'dev');
    await unlink(marker);
    await until(async () => (await control.inspect()).phase === 'branch-paused');
    assert.equal(await readFile(join(root, '.runtime/ready'), 'utf8'), 'biyi:' + current);
    assert.equal(await builds.request(), null);
    await writeFile(check, 'export {}');
    git('switch', 'biyi');
    const latest = await builds.fingerprint();
    await until(async () => !!(await builds.request())?.startsWith(latest));
    await until(async () => (await control.inspect()).phase === 'watching');
    const published = await builds.initial(true);
    assert.equal(published.request, await builds.request());
    assert.ok(published.entry.pathname.endsWith('/bootstrap/desktop-plugin-worker.ts'));
    assert.equal(await readFile(published.entry, 'utf8'), 'export const value = 3');
    git('switch', 'main');
    await until(async () => (await control.inspect()).phase === 'branch-paused');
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
