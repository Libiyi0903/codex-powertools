import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { desktop } from '../../src/adapters/desktop/desktop-page-bridge.ts';

test('opening a folder omits the task epoch while branch checks retain it, including zero', async t => {
  const calls: unknown[][] = [];
  const bridge = { validGit(...args: unknown[]) { calls.push(args); return true; } };
  const page = await desktop(async <T>(method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'session' } as T;
    if (method === 'Target.detachFromTarget') return {} as T;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://local' } } } as T;
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 } as T;
    assert.equal(method, 'Runtime.evaluate');
    const expression = String(params?.expression);
    // Exercise the call sent to the renderer, without installing the UI.
    const value = expression.startsWith('globalThis.__codexPowertoolsBridge.validGit(')
      ? runInNewContext(expression, { __codexPowertoolsBridge: bridge }) : true;
    return { result: { value } } as T;
  }).attach('test');
  t.after(() => page.dispose());
  assert.ok(page.validGit);
  await page.validGit('thread', 1, 2, undefined);
  await page.validGit('thread', 1, 3, 0);
  await page.validGit('thread', 1, 4, 9);
  await page.validGit('thread', 1, 5, 10, true);
  assert.deepEqual(calls, [['thread', 1, 2], ['thread', 1, 3, 0], ['thread', 1, 4, 9], ['thread', 1, 5, 10, true]]);
});
