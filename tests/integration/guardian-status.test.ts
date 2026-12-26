import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { desktopStatus } from '../../scripts/cli/system.ts';
import { setup, uninstall } from '../../scripts/installer/setup.ts';
import { atomic, connectedRun, desktopInUse, folder } from '../../scripts/installer/state.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

for (const phase of ['protected', 'stopped']) {
  test('desktop status identifies the ' + phase + ' guardian without reporting a connection', () => {
    const status = desktopStatus(JSON.stringify({
      phase, instances: 1, assistantRunning: true, privatePipe: false, run: 'private-run',
    }));
    assert.equal(status.state, 'ready');
    assert.partialDeepStrictEqual(status.data, { phase, assistantRunning: true, privatePipe: false });
    assert.match(status.lines.join(' '), phase === 'protected' ? /插件服务不可用/ : /插件已停止/);
    assert.doesNotMatch(JSON.stringify(status), /已连接|private-run/);
  });

  test(phase + ' protects the installation without accepting a hot update', async t => {
    const root = await tempdir(t);
    const receipt = join(folder(root), 'ownership.json');
    const contents = JSON.stringify({ managed: false });
    await atomic(receipt, contents);
    await atomic(join(root, '.runtime', 'desktop-host', 'state.json'),
      JSON.stringify({ run: randomUUID(), phase, heartbeat: Date.now() }));
    const errors: string[] = [];
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', (msg: string) => errors.push(msg));
    assert.equal(desktopInUse(root), true);
    assert.equal(connectedRun(root), undefined);
    assert.equal(await uninstall(root, true), 3);
    assert.match(errors.at(-1)!, /桌面仍在使用.*卸载/);
    if (process.platform === 'win32' && process.arch === 'x64') {
      // CLI-only with no integrations. The guard must return before preflight.
      assert.equal(await setup(root, 'install', ['--apply', '--cli', '--no-statusline']), 3);
      assert.match(errors.at(-1)!, /桌面仍在使用.*安装/);
    }
    assert.equal(await readFile(receipt, 'utf8'), contents);
  });
}

test('only a recent desktop heartbeat holds the installation', async t => {
  const root = await tempdir(t);
  const path = join(root, '.runtime', 'desktop-host', 'state.json');
  const run = randomUUID();
  assert.equal(desktopInUse(root), false);
  for (const phase of ['starting', 'connected', 'paused']) {
    await atomic(path, JSON.stringify({ run, phase, heartbeat: Date.now() }));
    assert.equal(desktopInUse(root), true);
    assert.equal(connectedRun(root), run);
  }
  for (const phase of ['protected', 'stopped', 'connected']) {
    await atomic(path, JSON.stringify({ run, phase, heartbeat: Date.now() - 46_000 }));
    assert.equal(desktopInUse(root), false);
    assert.equal(connectedRun(root), undefined);
  }
  await atomic(path, JSON.stringify({ run, phase: 'client-closed', heartbeat: Date.now() }));
  assert.equal(desktopInUse(root), false);
  assert.equal(connectedRun(root), undefined);
});
