import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { desktop } from '../../src/adapters/desktop/desktop-page-bridge.ts';

test('automatic probes require fresh settings receipts from each sampled window', async t => {
  const ready = new Set(['chat', 'dashboard']);
  const polls: string[] = [];
  const adapter = desktop(async <T>(method: string, params?: Record<string, unknown>, session?: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: params?.targetId } as T;
    if (method === 'Target.detachFromTarget') return {} as T;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://local' } } } as T;
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 } as T;
    assert.equal(method, 'Runtime.evaluate');
    const source = String(params?.expression);
    if (!source.startsWith('globalThis.__codexPowertoolsBridge.')) return { result: { value: true } } as T;
    polls.push(source.split('.').at(-1)!);
    const available = ready.has(session!);
    // An attached sidebar button or a stale open flag alone cannot certify
    // that the settings entry is still accessible.
    const value = source.includes('.settingsOnly(')
      ? { available } : { settingsAvailable: available, radarAvailable: true, tracker: { open: true } };
    return { result: { value } } as T;
  });
  const chat = await adapter.attach('chat');
  const dashboard = await adapter.attach('dashboard');
  t.after(() => chat.dispose());
  t.after(() => dashboard.dispose());
  const poll = async () => { await chat.sample(); await dashboard.sample(); return { windows: 2 }; };
  assert.deepEqual(await adapter.verifyMounts(poll), { summary: { windows: 2 }, mounted: ['chat', 'dashboard'] });
  ready.delete('dashboard');
  assert.deepEqual((await adapter.verifyMounts(poll)).mounted, ['chat']);
  assert.deepEqual(polls, Array(4).fill('sample(true)'));
  assert.deepEqual((await adapter.verifyMounts(() => dashboard.settingsOnly!(true))).mounted, []);
  ready.add('dashboard');
  assert.deepEqual((await adapter.verifyMounts(() => dashboard.settingsOnly!(true))).mounted, ['dashboard']);
  await assert.rejects(adapter.verifyMounts(async () => { await chat.sample(); throw new Error('lost'); }), /lost/);
  await chat.sample();
  assert.equal(polls.at(-1), 'sample()');
});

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
