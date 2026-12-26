import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn, setTimeout as wait } from 'node:timers/promises';
import { desktopPipe, releaseChannel } from '../../scripts/desktop-pipe.ts';
import { pipeClient } from '../../src/adapters/desktop/worker-pipe-client.ts';

type Request = { id: number; method: string; sessionId?: string; params: { sessionId?: string } };

function transport(t: TestContext) {
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  t.after(() => pipe.close());
  const sent: Request[] = [];
  const receive = (frame: object) => rx.write(JSON.stringify(frame) + '\0');
  const detach = (sessionId: string) => receive({ method: 'Target.detachedFromTarget', params: { sessionId } });
  tx.on('data', data => {
    const req: Request = JSON.parse(data.toString().slice(0, -1));
    sent.push(req);
    if (req.method === 'Target.attachToTarget') {
      receive({ id: req.id, result: { sessionId: 'session-' + req.id } });
    } else if (req.method === 'Target.detachFromTarget') {
      receive({ id: req.id, result: {} });
    }
  });
  return { pipe, sent, receive, detach };
}

function outcome(promise: Promise<unknown>) {
  return promise.then(value => value, () => 'rejected');
}

test('detaching one window rejects all its in-flight calls before the next turn', async t => {
  const { pipe, receive, detach, sent } = transport(t);
  const pending = ['Runtime.callFunctionOn', 'Runtime.releaseObject', 'Runtime.evaluate']
    .map(method => outcome(pipe.rpc(method, {}, 'gone')));
  const other = outcome(pipe.rpc('Runtime.evaluate', {}, 'sibling'));
  const list = outcome(pipe.rpc('Target.getTargets'));
  detach('gone');
  const result = await Promise.race([Promise.all(pending), nextTurn('still pending')]);
  assert.deepEqual(result, ['rejected', 'rejected', 'rejected']);
  receive({ id: sent[0]!.id, sessionId: 'gone', result: 'late' });
  receive({ id: sent[3]!.id, sessionId: 'gone', result: 'wrong window' });
  receive({ id: sent[3]!.id, sessionId: 'sibling', result: 'ok' });
  receive({ id: sent[4]!.id, result: 'listed' });
  assert.deepEqual(await Promise.all([other, list]), ['ok', 'listed']);
  assert.equal(pipe.signal.aborted, false);
});

test('late cleanup does not send to a detached session or wait for the RPC timeout', async t => {
  const { pipe, receive, detach, sent } = transport(t);
  const old = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: 'page', flatten: true });
  detach(old.sessionId);
  const n = sent.length;
  const cleanup = outcome(pipe.rpc('Runtime.callFunctionOn', {}, old.sessionId));
  assert.equal(await Promise.race([cleanup, nextTurn('still pending')]), 'rejected');
  await assert.rejects(pipe.rpc('Target.detachFromTarget', { sessionId: old.sessionId }));
  assert.equal(sent.length, n);
  const fresh = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: 'page', flatten: true });
  const next = outcome(pipe.rpc('Runtime.evaluate', {}, fresh.sessionId));
  const id = sent.at(-1)!.id;
  detach(old.sessionId);
  receive({ id, sessionId: old.sessionId, result: 'stale' });
  receive({ id, result: 'missing session' });
  receive({ id, sessionId: fresh.sessionId, result: 'fresh' });
  assert.equal(await next, 'fresh');
});

test('a root session-not-found error retires only the session of the outstanding request', async t => {
  const { pipe, receive, sent } = transport(t);
  const first = outcome(pipe.rpc('Runtime.evaluate', {}, 'gone'));
  const second = outcome(pipe.rpc('Runtime.callFunctionOn', {}, 'gone'));
  const live = outcome(pipe.rpc('Runtime.evaluate', {}, 'live'));
  const id = sent[2]!.id;
  const error = { code: -32001, message: 'Session with given id not found.' };
  receive({ id, sessionId: 'other', error });
  receive({ id, error: { code: -32000 } });
  receive({ id, error, result: 'malformed' });
  receive({ method: 'Target.detachedFromTarget', sessionId: 'other', params: { sessionId: 'live' } });
  receive({ id: sent[0]!.id, error });
  const cancelled = await Promise.race([Promise.all([first, second]), nextTurn('still pending')]);
  assert.deepEqual(cancelled, ['rejected', 'rejected']);
  receive({ id, sessionId: 'live', result: 'ok' });
  assert.equal(await live, 'ok');
  receive({ id, error });
  const late = outcome(pipe.rpc('Runtime.releaseObject', {}, 'gone'));
  assert.equal(await Promise.race([late, nextTurn('still pending')]), 'rejected');
  assert.equal(sent.length, 3);
  const next = outcome(pipe.rpc('Runtime.evaluate', {}, 'live'));
  receive({ id: sent.at(-1)!.id, sessionId: 'live', result: 'alive' });
  assert.equal(await next, 'alive');
});

test('a worker loses its closed page without losing another worker or inheriting its rights', async t => {
  const { pipe, receive, detach, sent } = transport(t);
  const left = releaseChannel(pipe), right = releaseChannel(pipe);
  t.after(() => { left.close(); right.close(); });
  const a = pipeClient(left.port), b = pipeClient(right.port);
  const old = await a.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: 'A', flatten: true });
  const sibling = await b.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: 'B', flatten: true });
  const pending = outcome(a.rpc('Runtime.evaluate', {}, old.sessionId));
  // A second request on the same port fences delivery of the first.
  await assert.rejects(a.rpc('Runtime.evaluate', {}, sibling.sessionId));
  assert.equal(sent.at(-1)?.sessionId, old.sessionId);
  detach(old.sessionId);
  assert.equal(await Promise.race([pending, wait(800, 'still pending', { ref: false })]), 'rejected');
  // Reclaiming old transport history must never restore a worker's rights.
  for (let i = 0; i < 512; i++) detach('closed-' + i);
  assert.equal(pipe.isDetached?.(old.sessionId), false);
  assert.equal(pipe.isDetached?.('closed-511'), true);
  const n = sent.length;
  const late = outcome(a.rpc('Runtime.releaseObject', {}, old.sessionId));
  await assert.rejects(a.rpc('Target.detachFromTarget', { sessionId: sibling.sessionId }));
  assert.equal(sent.length, n);
  assert.equal(await late, 'rejected');
  const live = outcome(b.rpc('Runtime.evaluate', {}, sibling.sessionId));
  await assert.rejects(b.rpc('Runtime.evaluate', {}, old.sessionId));
  const id = sent.at(-1)!.id;
  receive({ id, sessionId: sibling.sessionId, result: 'ok' });
  assert.equal(await live, 'ok');
  assert.equal(pipe.signal.aborted, false);
});

test('an attach reply immediately followed by detach cannot grant a stale session', async t => {
  const tx = new PassThrough(), rx = new PassThrough();
  const pipe = desktopPipe(tx, rx);
  const channel = releaseChannel(pipe);
  t.after(() => { channel.close(); pipe.close(); });
  tx.once('data', data => {
    const { id } = JSON.parse(data.toString().slice(0, -1));
    const attached = JSON.stringify({ id, result: { sessionId: 'old' } });
    const detached = JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'old' } });
    rx.write(attached + '\0' + detached + '\0');
  });
  const worker = pipeClient(channel.port);
  await assert.rejects(worker.rpc('Target.attachToTarget', { targetId: 'A', flatten: true }));
  assert.equal(pipe.signal.aborted, false);
});

for (const fault of ['bad JSON', 'oversize'] as const) {
  test(fault + ' fails RPCs while keeping both physical pipe ends open and draining', async () => {
    const tx = new PassThrough(), rx = new PassThrough();
    const pipe = desktopPipe(tx, rx);
    try {
      const pending = outcome(pipe.rpc('Target.getTargets'));
      if (fault === 'bad JSON') rx.write('invalid\0');
      else {
        rx.write(Buffer.alloc(8 * 1024 * 1024, 32));
        rx.write('x');
      }
      assert.equal(await Promise.race([pending, nextTurn('still pending')]), 'rejected');
      assert.equal(pipe.signal.aborted, true);
      assert.equal(tx.destroyed, false);
      assert.equal(rx.destroyed, false);
      rx.write(Buffer.alloc(65536, 32));
      assert.equal(rx.readableLength, 0);
      await assert.rejects(pipe.rpc('Target.getTargets'));
    } finally { pipe.close(); }
    assert.equal(tx.destroyed, true);
    assert.equal(rx.destroyed, true);
  });
}
