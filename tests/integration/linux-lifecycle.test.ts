import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { desktopPipe } from '../../scripts/desktop-pipe.ts';
import { exercise } from '../linux/desktop-lifecycle.ts';

function fixture(failAt = 0) {
  const input = new PassThrough(), output = new PassThrough();
  const pipe = desktopPipe(input, output);
  const calls: unknown[] = [];
  input.on('data', data => {
    const request = JSON.parse(data.toString().slice(0, -1));
    calls.push(request);
    const protocolVersion = calls.length === failAt ? 'private-error' : '1.3';
    output.write(JSON.stringify({ id: request.id, result: { protocolVersion } }) + '\0');
  });
  return { pipe, calls };
}

test('two health workers pause and close independently on one private transport', async t => {
  const { pipe, calls } = fixture();
  t.after(pipe.close);
  await exercise(pipe);
  assert.deepEqual(calls, [1, 2, 3].map(id => ({ id, method: 'Browser.getVersion', params: {} })));
  assert.equal(pipe.signal.aborted, false);
});

test('bad protocol in either worker or the final host check fails without leaking replies', async t => {
  for (const position of [1, 2, 3]) {
    const { pipe, calls } = fixture(position);
    t.after(pipe.close);
    await assert.rejects(exercise(pipe), { message: 'Lifecycle check failed' });
    assert.equal(calls.length, position);
    assert.equal(pipe.signal.aborted, false);
  }
});

test('a closed desktop connection cannot start a health worker', async () => {
  const { pipe, calls } = fixture();
  pipe.close();
  await assert.rejects(exercise(pipe), { message: 'Lifecycle check failed' });
  assert.deepEqual(calls, []);
});
