import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { desktopPipe } from '../../scripts/desktop-pipe.ts';
import { healthConnection, inheritedDesktopPipe, sameBrowser } from '../../scripts/launchers/linux-private-pipe.ts';
import { checkLifecycle } from '../linux/check-lifecycle.ts';

function setup(changed = false) {
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  const calls: string[] = [];
  let checked = false;
  tx.on('data', frame => {
    const { method, id } = JSON.parse(frame.toString().slice(0, -1));
    calls.push(method);
    const result = method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'private' } :
      { processInfo: [{ type: 'browser', id: changed && checked ? 201 : 200 }, { type: 'renderer', id: 222 }] };
    if (method === 'SystemInfo.getProcessInfo') checked = true;
    rx.write(JSON.stringify({ id, result }) + '\0');
  });
  return { pipe, calls };
}

test('inherited endpoints cannot be standard streams, identical or invalid descriptors', () => {
  for (const args of [[0, 1], [2, 3], [5, 5], [-1, 6], [2.5, 8]] as const) {
    assert.throws(() => inheritedDesktopPipe(args[0], args[1]));
  }
});

test('health transport forwards only a version read and strips extra fields', async t => {
  const { pipe, calls } = setup();
  t.after(pipe.close);
  const health = healthConnection(pipe);
  for (const method of ['Target.getTargets', 'Page.getFrameTree', 'SystemInfo.getProcessInfo', 'Browser.close']) {
    await assert.rejects(health.rpc(method));
  }
  await assert.rejects(health.rpc('Browser.getVersion', { message: 'private' }));
  await assert.rejects(health.rpc('Browser.getVersion', {}, 'other'));
  assert.deepEqual(await health.rpc('Browser.getVersion'), { protocolVersion: '1.3' });
  health.close();
  await assert.rejects(health.rpc('Browser.getVersion'));
  assert.deepEqual(calls, ['Browser.getVersion']);
  assert.ok(await sameBrowser(pipe, 200));
  assert.equal(await sameBrowser(pipe, 222), false);
  const next = healthConnection(pipe);
  pipe.close();
  assert.equal(next.signal.aborted, true);
});

test('reject a different child before bringing up workers and recheck identity on release', async t => {
  const first = setup();
  t.after(first.pipe.close);
  assert.equal(await checkLifecycle(first.pipe, 201), 'identity');
  assert.equal(first.calls.length, 2);
  for (const changed of [false, true]) {
    const { pipe, calls } = setup(changed);
    t.after(pipe.close);
    assert.equal(await checkLifecycle(pipe, 200), changed ? 'recheck' : 'complete');
    assert.deepEqual(calls, ['Browser.getVersion', 'SystemInfo.getProcessInfo', 'Browser.getVersion',
      'Browser.getVersion', 'Browser.getVersion', 'SystemInfo.getProcessInfo']);
    assert.equal(pipe.signal.aborted, false);
  }
});
