import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext, Script } from 'node:vm';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { linuxSession } from '../../scripts/launchers/linux-session.ts';
import { desktopDocuments, desktopShell } from '../../scripts/launchers/linux-session-pages.ts';
import { workerRuntime } from '../../scripts/worker-supervisor.ts';

const app = 'app://-/index.html?restoreLastRoute=1';
const pid = 581;
const entry = new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url);
const probe = '(' + desktopShell.toString() + ')()';

function fixture() {
  const page = { type: 'page', targetId: 'private-page', url: app };
  const frame = { url: app, loaderId: 'loader', id: 'main', parentId: undefined as string | undefined };
  const life = new AbortController();
  const calls: string[] = [], expressions: string[] = [];
  const state = { pid, protocol: '1.3', shell: true, visible: true, installs: 0, polls: 0, attached: 0 };
  const pipe: DesktopPipe = {
    signal: life.signal, close: () => life.abort(),
    async rpc<T>(method: string, params: Record<string, unknown> = {}, session?: string) {
      calls.push(method);
      switch (method) {
        case 'Browser.getVersion': return { protocolVersion: state.protocol } as T;
        case 'SystemInfo.getProcessInfo': return { processInfo: [{ type: 'browser', id: state.pid }] } as T;
        case 'Target.getTargets': return { targetInfos: [page,
          { ...page, targetId: 'webview', url: 'https://example.org/' },
          { ...page, targetId: 'utility', url: 'app://-/search.html' },
          { ...page, targetId: 'other', type: 'iframe' },
        ] } as T;
        case 'Target.attachToTarget':
          assert.deepEqual(params, { targetId: page.targetId, flatten: true });
          state.attached++;
          return { sessionId: 'private-session' } as T;
        case 'Target.detachFromTarget': return {} as T;
        case 'Page.getFrameTree': return { frameTree: { frame: { ...frame } } } as T;
        case 'Page.createIsolatedWorld': return { executionContextId: 54 } as T;
        case 'Runtime.evaluate': {
          assert.equal(session, 'private-session');
          const source = String(params.expression);
          expressions.push(source);
          if (source === probe) return { result: { value: state.shell } } as T;
          if (source.includes('function installBridge(')) {
            new Script(source);
            state.installs++;
          }
          if (source.includes('\nglobalThis.__codexPowertoolsBridge.waitForChange()')) throw new Error('suspended');
          if (source.includes('\nglobalThis.__codexPowertoolsBridge.sample(true)')) {
            state.polls++;
            return { result: { value: {
              state: 'no-composer', revision: 1, threadId: null, settingsAvailable: state.visible,
            } } } as T;
          }
          return { result: { value: true } } as T;
        }
        default: throw new Error('Unexpected command');
      }
    },
  };
  return { pipe, page, frame, state, calls, expressions };
}

test('a wrong browser or protocol fails before a worker is given the pipe', async () => {
  for (const failure of [{ pid: 0 }, { protocol: 'wrong' }]) {
    const { state, pipe, calls } = fixture();
    Object.assign(state, failure);
    const states: unknown[] = [];
    await linuxSession(pipe, pid, message => states.push(message), () => assert.fail('unexpected worker'));
    assert.deepEqual(states, [{ phase: 'connecting', windows: 0, mounted: 0 }, { phase: 'failed', windows: 0, mounted: 0 }]);
    assert(!calls.includes('Target.getTargets'));
  }
});

async function attach(pipe: DesktopPipe) {
  await pipe.rpc('Target.getTargets');
  const { sessionId } = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget',
    { targetId: 'private-page', flatten: true });
  await pipe.rpc('Page.getFrameTree', {}, sessionId);
  await pipe.rpc('Page.createIsolatedWorld', { frameId: 'main', worldName: 'CodexPowertools.DesktopBridge' }, sessionId);
  return sessionId;
}

test('only the official app top frame can receive the UI, never a login, subframe or utility', async () => {
  for (const url of ['https://-/index.html', 'app://elsewhere/index.html', 'app://-@host/index.html',
    'app://-/a/../index.html', 'app://-/auth.html', 'app://-/index.html#spoof']) {
    const { page, pipe, calls } = fixture();
    page.url = url;
    await assert.rejects(attach(desktopDocuments(pipe)));
    assert(!calls.includes('Target.attachToTarget'));
  }
  for (const change of [{ url: 'app://-/login.html' }, { parentId: 'parent' }, { loaderId: '' }]) {
    const { frame, pipe, calls } = fixture();
    Object.assign(frame, change);
    await assert.rejects(attach(desktopDocuments(pipe)));
    assert(!calls.includes('Runtime.evaluate'));
  }
  const { state, pipe, expressions } = fixture();
  state.shell = false;
  await assert.rejects(attach(desktopDocuments(pipe)));
  assert.deepEqual(expressions, [probe]);
});

test('the guard runs atomically with each script and refuses lost UI ownership and stale loaders', async () => {
  const { pipe, expressions, frame } = fixture();
  const scoped = desktopDocuments(pipe);
  const id = await attach(scoped);
  const params = { expression: 'globalThis.sideEffect = true; 42', silent: true, returnByValue: true };
  const run = () => scoped.rpc('Runtime.evaluate', params, id);
  await run();
  const source = expressions.at(-1)!;
  function page(owned = true, login = false) {
    const win = {};
    return {
      self: win, top: win, location: new URL(app), sideEffect: false,
      document: {
        readyState: 'complete',
        querySelector: (selector: string) => selector.includes('login') ? login : true,
        querySelectorAll: () => owned ? [{}] : [],
      },
    };
  }
  assert.equal(runInNewContext(source, page()), 42);
  for (const target of [page(false), page(true, true), { ...page(), top: {} },
    { ...page(), location: new URL('https://-/index.html') }]) {
    runInNewContext(source, target);
    assert.equal(target.sideEffect, false);
  }
  await assert.rejects(scoped.rpc('Runtime.evaluate', { ...params, contextId: 10 }, id));
  await assert.rejects(scoped.rpc('Runtime.callFunctionOn', { objectId: 'unknown' }, id));
  await assert.rejects(scoped.rpc('Page.reload', {}, id));
  await assert.rejects(scoped.rpc('Browser.close'));
  await assert.rejects(scoped.rpc('Runtime.evaluate', params, 'foreign-session'));
  frame.loaderId = 'replacement';
  await assert.rejects(run());
  await assert.rejects(scoped.rpc('Runtime.evaluate', { ...params, contextId: 54 }, id));
  assert.equal(expressions.length, 2);
});

test('the real worker remounts after a reload and never accepts an invisible settings entry', async t => {
  const home = await mkdtemp(join(tmpdir(), 'powertools-session-'));
  const { pipe, state, page, frame } = fixture();
  const worker = workerRuntime(entry, { pipe: desktopDocuments(pipe), home });
  t.after(async () => { await worker.close(); pipe.close(); await rm(home, { recursive: true, force: true }); });
  await worker.prepare();
  const tick = async () => {
    const receipts = new Set<string>();
    const result = await worker.tick(receipts);
    assert.equal(result.windows, 1);
    return receipts.size;
  };
  state.visible = false;
  assert.equal(await tick(), 0);
  state.visible = true;
  assert.equal(await tick(), 1);
  frame.loaderId = 'replacement';
  assert.equal(await tick(), 0);
  frame.url = page.url = 'app://-/index.html?initialRoute=%2Fnew';
  assert.equal(await tick(), 1);
  assert.equal(state.installs, 2);
});

test('a persistent session needs two matching worker receipts and reports no identifiers', { timeout: 12000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'powertools-session-'));
  const { pipe, state } = fixture();
  t.after(async () => { pipe.close(); await rm(home, { recursive: true, force: true }); });
  const reports: unknown[] = [];
  const stop = setTimeout(pipe.close, 7000);
  try {
    await linuxSession(pipe, pid, msg => {
      reports.push(msg);
      if (msg.phase === 'mounted') pipe.close();
    }, scoped => workerRuntime(entry, { pipe: scoped, home }));
  } finally { clearTimeout(stop); }
  assert.deepEqual(reports, [
    { phase: 'connecting', windows: 0, mounted: 0 }, { phase: 'partial', windows: 1, mounted: 0 },
    { phase: 'mounted', windows: 1, mounted: 1 }, { phase: 'disconnected', windows: 0, mounted: 0 },
  ]);
  assert.equal(state.installs, 1);
  assert.equal(state.polls, 2);
});
