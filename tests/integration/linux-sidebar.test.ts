import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { homeFrame, homeURL, singleHome } from '../../scripts/launchers/linux-home.ts';
import { checkSidebar } from '../linux/check-sidebar.ts';
import { sidebarScript } from '../linux/sidebar-surface.ts';

const app = 'app://-/index.html?restoreLastRoute=1';
const pid = 245;
type Fault = 'none' | 'duplicate' | 'identity' | 'loader' | 'reload' | 'untrusted' | 'poll' | 'dispose' | 'detach';

async function run(fault: Fault = 'none', url = app, states = ['opened', 'confirmed']) {
  const calls: { method: string; params: Record<string, unknown>; session?: string }[] = [];
  const actions: string[] = [];
  const page = { type: 'page', targetId: 'page-id', url };
  const controller = new AbortController();
  let frames = 0, polls = 0;
  const pipe: DesktopPipe = {
    signal: controller.signal, close: () => controller.abort(),
    async rpc<T>(method: string, params: Record<string, unknown> = {}, session?: string) {
      calls.push({ method, params, session });
      switch (method) {
        case 'Browser.getVersion': return { protocolVersion: '1.3', product: 'private-product' } as T;
        case 'SystemInfo.getProcessInfo': return { processInfo: [
          { type: 'browser', id: fault === 'identity' ? pid + 1 : pid },
          { type: 'renderer', id: fault === 'identity' ? pid : pid + 1 },
        ] } as T;
        case 'Target.getTargets': return { targetInfos: fault === 'duplicate'
          ? [page, { ...page, targetId: 'other' }] : [page, { type: 'worker', targetId: 'worker', url: '' }] } as T;
        case 'Target.attachToTarget': return { sessionId: 'private-session' } as T;
        case 'Page.getFrameTree': {
          const changed = (fault === 'loader' && frames > 0) || (fault === 'reload' && actions.includes('install'));
          const loaderId = changed ? 'new-loader' : 'first-loader';
          frames++;
          return { frameTree: { frame: { id: 'top', loaderId, url } } } as T;
        }
        case 'Page.createIsolatedWorld': return { executionContextId: 73 } as T;
        case 'Runtime.evaluate': {
          const expression = String(params.expression);
          const action = expression === sidebarScript() ? 'install' :
            expression === 'globalThis.__ptRobotSidebar?.status()' ? 'poll' :
            expression === 'globalThis.__ptRobotSidebar?.dispose()' ? 'dispose' : 'unknown';
          actions.push(action);
          if (action === fault || action === 'unknown') throw new Error('private-script-error');
          const value = fault === 'untrusted' ? 'private-page-label' : action === 'dispose' ? true :
            action === 'install' ? 'ready' : states[polls++];
          return { result: { type: typeof value, value } } as T;
        }
        case 'Target.detachFromTarget':
          if (fault === 'detach') throw new Error('private-detach-error');
          return {} as T;
        default: throw new Error('Unsupported method');
      }
    },
  };
  const report = await checkSidebar(pipe, pid);
  // Check the transcript outside rpc so the launcher's error handling cannot hide a failed assertion.
  for (const { method, params, session } of calls) {
    assert.equal(session, /^(Page|Runtime)\./.test(method) ? 'private-session' : undefined);
    switch (method) {
      case 'Browser.getVersion': case 'SystemInfo.getProcessInfo': case 'Target.getTargets': case 'Page.getFrameTree': break;
      case 'Target.attachToTarget': assert.deepEqual(params, { targetId: page.targetId, flatten: true }); break;
      case 'Page.createIsolatedWorld': assert.equal(params.frameId, 'top'); break;
      case 'Runtime.evaluate':
        assert.equal(params.contextId, 73);
        assert.equal(params.returnByValue, true);
        assert.equal(params.silent, true);
        break;
      case 'Target.detachFromTarget': assert.deepEqual(params, { sessionId: 'private-session' }); break;
      default: assert.fail('Unexpected command: ' + method);
    }
  }
  assert.ok(!actions.includes('unknown'));
  assert.doesNotMatch(JSON.stringify(report), /private-|app:\/\/|https:\/\//);
  return { report, actions, methods: calls.map(call => call.method) };
}

test('the isolated panel requires explicit acknowledgement before removal and detach', async () => {
  const { report, actions, methods } = await run();
  assert.deepEqual(report, { stage: 'complete', mounted: true, opened: true, acknowledged: true,
    returned: true, removed: true, detached: true, retried: false });
  assert.deepEqual(actions, ['install', 'poll', 'poll', 'dispose']);
  assert.equal(methods.filter(method => method === 'Page.createIsolatedWorld').length, 1);
  assert.equal(methods.filter(method => method === 'Target.detachFromTarget').length, 1);
});

test('dismissal keeps the entry available until the visible action is acknowledged on a fresh open', async () => {
  const { report, actions } = await run('none', app, ['opening', 'opened', 'retry', 'retry', 'opened', 'confirmed']);
  assert.equal(report.stage, 'complete');
  assert.ok(report.retried && report.acknowledged && report.returned);
  assert.deepEqual(actions, ['install', ...Array(6).fill('poll'), 'dispose']);
});

test('neither blank content, dismissal nor stale or unrecognized confirmation counts as a return', async () => {
  const cases = [['panel-text'], ['panel-action'], ['panel-size'], ['confirmed'], ['opened', 'closed'],
    ['opened', 'retry', 'confirmed'], ['opened', 'private-page-label'], ['opened']];
  await Promise.all(cases.map(async states => {
    const { report } = await run('none', app, states);
    assert.notEqual(report.stage, 'complete');
    if (states[0]?.startsWith('panel-')) assert.equal(report.stage, states[0]);
    assert.ok(report.removed && report.detached);
    assert.ok(!report.acknowledged && !report.returned);
  }));
});

test('only startup routes and unfragmented, matching top frames qualify for the sidebar', async () => {
  for (const url of ['https://-/index.html', 'app://spoof/index.html', app + '#private-thread', app + '&next=private-url']) {
    assert.equal(homeURL(url), false);
    const { report, methods } = await run('none', url);
    assert.notEqual(report.stage, 'complete');
    assert.ok(!methods.includes('Target.attachToTarget'));
  }
  const page = singleHome([{ type: 'page', targetId: 'one', url: 'app://-/index.html?initialRoute=%2Fnew' }]);
  const frame = { id: 'top', loaderId: 'loader', url: page.url };
  for (const change of [{ url: app }, { parentId: 'parent' }, { urlFragment: '#fragment' }, { loaderId: '' }]) {
    assert.throws(() => homeFrame(page, { ...frame, ...change }));
  }
});

test('two matching pages never cause an arbitrary attachment', async () => {
  const { report, methods } = await run('duplicate');
  assert.notEqual(report.stage, 'complete');
  assert.ok(methods.includes('Target.getTargets'));
  assert.ok(!methods.includes('Target.attachToTarget'));
});

test('a matching renderer PID cannot substitute for the child browser', async () => {
  const { report, methods } = await run('identity');
  assert.notEqual(report.stage, 'complete');
  assert.deepEqual(methods, ['Browser.getVersion', 'SystemInfo.getProcessInfo']);
});

test('a new loader for the same frame and URL invalidates the check and releases the session', async () => {
  for (const failure of ['loader', 'reload'] as const) {
    const { report, actions, methods } = await run(failure);
    assert.notEqual(report.stage, 'complete');
    assert.deepEqual(actions, failure === 'loader' ? [] : ['install']);
    assert.equal(report.removed, false);
    assert.equal(report.detached, true);
    assert.ok(methods.filter(method => method === 'Page.getFrameTree').length >= 2);
    assert.equal(methods.filter(method => method === 'Target.attachToTarget').length, 1);
  }
});

test('private errors are withheld, cleanup is attempted and failed cleanup cannot report success', async () => {
  const denied = await run('untrusted');
  assert.equal(denied.report.stage, 'unavailable');
  assert.deepEqual(denied.actions, ['install']);
  assert.equal(denied.report.detached, true);
  await Promise.all((['poll', 'dispose', 'detach'] as const).map(async failure => {
    const { report, actions, methods } = await run(failure);
    assert.notEqual(report.stage, 'complete');
    assert.ok(actions.includes('dispose'));
    assert.ok(methods.includes('Target.detachFromTarget'));
    assert.equal(report.removed, failure !== 'dispose');
    assert.equal(report.detached, failure !== 'detach');
  }));
});
