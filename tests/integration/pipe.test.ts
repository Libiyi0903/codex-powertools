import { desktopRequests } from '../../src/adapters/desktop/desktop-requests.ts';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { desktopPipe, releaseChannel } from '../../scripts/desktop-pipe.ts';
import { pipeClient } from '../../src/adapters/desktop/worker-pipe-client.ts';
import { controls } from '../../scripts/desktop-plugin-host.ts';
import { desktopArguments, packageLauncher } from '../../scripts/private-pipe-launcher.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { releases } from '../../scripts/local-release-store.ts';

test('an icon start gets only the pipe, a toast adds one exact opaque click argument', () => {
  assert.deepEqual(desktopArguments(), ['--remote-debugging-pipe']);
  for (const tag of ['0', '00012345678901234567', '18446744073709551615']) {
    assert.deepEqual(desktopArguments(tag), ['--remote-debugging-pipe', 'type=click&tag=' + tag]);
  }
  for (const bad of ['', '1\n', '１２', '-2', '1&action=open', '--profile', '2 3', '1'.repeat(21)]) {
    assert.throws(() => desktopArguments(bad), /Invalid notification activation/);
  }
});

test('package launcher rejects missing and unverified desktop aliases before a restart', async t => {
  const folder = await tempdir(t);
  const packagePath = join(folder, 'OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0', 'app', 'ChatGPT.exe');
  const aliasFolder = join(folder, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0');
  const saved = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = folder;
    await assert.rejects(packageLauncher(join(folder, 'ChatGPT.exe')), /Unexpected desktop package/);
    await assert.rejects(packageLauncher(packagePath));
    await mkdir(aliasFolder, { recursive: true });
    await writeFile(join(aliasFolder, 'chatgpt-desktop.exe'), 'not an execution alias');
    await assert.rejects(packageLauncher(packagePath));
  } finally {
    if (saved === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved;
  }
});

test('desktop requests reject timeout, write failure and disconnect without settling another session', async () => {
  const controller = new AbortController();
  const requests = desktopRequests(controller.signal, 20, message => {
    if (message.method === 'fail') throw new Error('unwritable');
  });
  const first = requests.rpc('first', {}, 'tab');
  requests.reply(1, 'wrong', 'another-tab');
  await assert.rejects(first, /Desktop request failed/);
  requests.reply(1, 'late', 'tab');
  await assert.rejects(requests.rpc('fail'), /Desktop request failed/);
  const last = requests.rpc('last', {}, 'tab');
  controller.abort();
  await assert.rejects(last, /Desktop request failed/);
  await assert.rejects(requests.rpc('stopped'), /Disconnected/);
});

test('pipe preserves split Unicode and message boundaries, checks sessions and ignores events', async () => {
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  const one = pipe.rpc('Target.getTargets');
  const two = pipe.rpc('Runtime.evaluate', {}, 'scope');
  const written = tx.read().toString().split('\0').filter(Boolean).map((s: string) => JSON.parse(s));
  assert.deepEqual(written.map((item: { id: number }) => item.id), [1, 2]);
  const answer = Buffer.from('{"method":"event"}\0{"id":2,"result":{},"sessionId":"wrong"}\0' +
    '{"id":2,"result":{"text":"中文"},"sessionId":"scope"}\0{"id":1,"result":[]}\0');
  const split = answer.indexOf('中文') + 1;
  rx.write(answer.subarray(0, split));
  rx.write(answer.subarray(split));
  assert.deepEqual(await one, []);
  assert.deepEqual(await two, { text: '中文' });
  const pending = pipe.rpc('Target.getTargets');
  rx.write('invalid\0');
  await assert.rejects(pending);
  assert.equal(pipe.signal.aborted, true);
  await assert.rejects(pipe.rpc('Target.getTargets'));
});

test('releasing one version cannot close the transport or access a different version’s page', async t => {
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  t.after(() => pipe.close());
  const detached: string[] = [];
  tx.on('data', data => {
    const query = JSON.parse(data.toString().slice(0, -1));
    if (query.method === 'Target.detachFromTarget') detached.push(query.params.sessionId);
    const result = query.method === 'Target.attachToTarget' ? { sessionId: query.params.targetId } : { ok: true };
    rx.write(JSON.stringify({ id: query.id, sessionId: query.sessionId, result }) + '\0');
  });
  const first = releaseChannel(pipe), second = releaseChannel(pipe);
  const a = pipeClient(first.port), b = pipeClient(second.port);
  await a.rpc('Target.attachToTarget', { targetId: 'a' });
  await b.rpc('Target.attachToTarget', { targetId: 'b' });
  await assert.rejects(a.rpc('Runtime.evaluate', {}, 'b'));
  await assert.rejects(b.rpc('Target.detachFromTarget', { sessionId: 'a' }));
  first.close();
  assert.deepEqual(detached, ['a']);
  assert.deepEqual(await b.rpc('Runtime.evaluate', {}, 'b'), { ok: true });
  second.close();
  assert.deepEqual(detached, ['a', 'b']);
  assert.equal(pipe.signal.aborted, false);
});

test('private launcher never falls back to a port-only build, raw source or modified publication', async t => {
  const root = await tempdir(t);
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  await mkdir(join(root, 'src/adapters/desktop'), { recursive: true });
  await writeFile(join(root, 'src/bootstrap/desktop-plugin-worker.ts'), 'export {}');
  const builds = releases(root);
  const old = await builds.publish(await builds.fingerprint());
  await builds.accept(old);
  await assert.rejects(builds.initial(true));
  await writeFile(join(root, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {}');
  const next = await builds.publish(await builds.fingerprint());
  assert.equal((await builds.initial(true)).request, next);
  assert.equal((await builds.initial()).request, old);
  await writeFile(join(root, '.runtime', next, 'bootstrap/desktop-plugin-worker.ts'), 'changed');
  await assert.rejects(builds.initial(true));
});

test('new hosts never reuse the old command mailbox', async t => {
  const root = await tempdir(t);
  const legacy = join(root, '.runtime', 'p5');
  await mkdir(legacy, { recursive: true });
  const current = join(root, '.runtime', 'desktop-host');
  assert.equal(controls(root).command, join(current, 'command.json'));
});

test('control requests are scoped, single-use and restricted to pause/resume/stop', async t => {
  const root = await tempdir(t);
  const io = controls(root);
  assert.equal(io.state, join(root, '.runtime', 'desktop-host', 'state.json'));
  await io.initialize();
  await io.record({ phase: 'paused' });
  const status = JSON.parse(await readFile(io.state, 'utf8'));
  assert.deepEqual(Object.keys(status).sort(), ['heartbeat', 'phase', 'run']);
  for (const [run, action, expected] of [['stale', 'stop'], [io.run, 'launch'], [io.run, 'resume', 'resume']]) {
    await writeFile(io.command, JSON.stringify({ run, action }));
    assert.equal(await io.next(), expected);
    assert.equal(await io.next(), undefined);
  }
});

test('repair waits for a stable desktop, confirms, respects cancellation and never retries', {
  skip: process.platform !== 'win32',
}, () => {
  const path = fileURLToPath(new URL('../desktop/repair-policy.ps1', import.meta.url));
  const run = (shell: string) => execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', path],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  let result;
  try { result = run('pwsh.exe'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    result = run('powershell.exe');
  }
  assert.equal(result.trim(), 'passed=24');
});
