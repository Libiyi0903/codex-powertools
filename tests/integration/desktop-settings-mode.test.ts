import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Supervisor, workerRuntime } from '../../scripts/worker-supervisor.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { desktop, bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { UpdateCenter } from '../../src/backend/maintenance/center.ts';
import { ResetRadar } from '../../src/backend/reset-radar/radar-controller.ts';
import { DesktopSession } from '../../src/backend/session/desktop-session.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import type { Desktop, Page, Presentation, SettingsReceipt } from '../../src/contracts/desktop-bridge.ts';
import type { MaintenanceAction, MaintenanceView } from '../../src/contracts/maintenance.ts';

function settings(enabled: boolean, revision: number): MaintenanceView {
  return {
    source: 'source', activeVersion: '1.1.0', components: ['desktop'], phase: 'idle',
    channel: 'main', density: 'standard', local: true, eligible: true, watching: true,
    preferences: { enabled, revision, autoCheckUpdates: true, autoInstallUpdates: false },
  };
}

test('disabled startup and new windows only exchange settings, including after a lost response', async t => {
  let view: MaintenanceView | undefined = settings(false, 5);
  const results = new Map<string, SettingsReceipt>([['a', { available: true }]]);
  const attached: string[] = [], closed: string[] = [], actions: MaintenanceAction[] = [];
  const desktop: Desktop = {
    list: async () => [...results.keys()],
    async attach(id, only) {
      assert.equal(only, true);
      attached.push(id);
      return {
        async settingsOnly(disabled) {
          assert.ok(disabled);
          return results.get(id)!;
        },
        sample: async () => assert.fail('Unexpected account or composer read'),
        present: async () => assert.fail('Unexpected regular presentation'),
        async dispose() { closed.push(id); },
      };
    },
  };
  const session = new DesktopSession(desktop, {
    view: () => view, dispatch: action => actions.push(action),
  }, () => assert.fail('Created business services while disabled'));
  t.after(() => session.stop());
  assert.deepEqual(await session.poll(), { windows: 1, counts: {}, settingsOnly: 1 });
  results.set('a', { available: true, action: 'pt:check' });
  results.set('b', { available: false, action: 'pt:channel:dev' });
  assert.deepEqual(await session.poll(), { windows: 2, counts: { reconnecting: 1 }, settingsOnly: 1 });
  results.set('a', { available: true, action: 'pt:pref:enabled:1:4' });
  results.set('b', { available: true, action: 'pt:confirm:stale' });
  await session.poll();
  // A stale renderer can submit arbitrary strings across the page bridge.
  results.set('a', { available: true, action: 'refresh-all' as MaintenanceAction });
  await session.poll();
  results.delete('a');
  results.set('b', { available: true, action: 'pt:pref:enabled:1:5' });
  await session.poll();
  view = undefined;
  await session.poll();
  assert.deepEqual(actions, ['pt:check', 'pt:pref:enabled:1:5']);
  assert.deepEqual(attached, ['a', 'b']);
  assert.deepEqual(closed, ['a']);
});

test('manual results stay in settings when automatic checks or installation are unavailable', async t => {
  const view = settings(true, 2);
  view.phase = 'ready';
  view.available = { version: '1.2.0', token: 'local', channel: 'main', notes: '' };
  let last: Presentation | undefined;
  const page: Page = {
    async sample() {
      return { state: 'no-composer', revision: 1, threadId: null,
        tracker: { open: true, serial: 1, page: 'settings' } };
    },
    async present(frame) { last = frame; return { accepted: true, visible: false }; },
    async dispose() {},
  };
  const companion = new Companion({ list: async () => ['page'], attach: async () => page },
    async () => assert.fail('Read a chat from settings'), undefined, undefined, undefined, undefined,
    undefined, undefined, { view: () => view, dispatch() {} });
  t.after(() => companion.stop());
  await companion.poll();
  assert.equal(last?.updateNotice?.version, '1.2.0');
  view.preferences!.autoCheckUpdates = false;
  await companion.poll();
  assert.equal(last?.updateNotice, null);
  assert.equal(last?.tracker?.settings?.available?.version, '1.2.0');
  view.preferences!.autoCheckUpdates = true;
  view.manualInstallBlocked = 'Incompatible';
  await companion.poll();
  assert.equal(last?.updateNotice, null);
  assert.equal(last?.tracker?.settings?.available?.version, '1.2.0');
});

test('a pause delivered after leaving settings can only disable the current preference revision', async t => {
  const actions: MaintenanceAction[] = [];
  let view = settings(true, 0);
  let disableRequest = 0;
  const page: Page = {
    async sample() { return { state: 'no-composer', revision: 5, threadId: null, disableRequest }; },
    async present() { return { accepted: true, visible: false }; },
    async dispose() {},
  };
  const companion = new Companion({ list: async () => ['a'], attach: async () => page },
    async () => assert.fail('Unexpected resolver'), undefined, undefined, undefined, undefined,
    undefined, undefined, { view: () => view, dispatch: action => actions.push(action) });
  t.after(() => companion.stop());
  await companion.poll();
  view = settings(true, 2);
  await companion.poll();
  disableRequest = 2;
  await companion.poll();
  view = settings(false, 3);
  disableRequest = 3;
  await companion.poll();
  assert.deepEqual(actions, ['pt:pref:enabled:0:0', 'pt:pref:enabled:0:2']);
});

test('two windows submitting the same toggle in one poll issue a single preference write', async t => {
  const actions: MaintenanceAction[] = [];
  let view = settings(true, 3);
  const desktop: Desktop = {
    list: async () => ['settings', 'chat'],
    async attach(id) {
      return {
        async sample() {
          return { state: 'no-composer', revision: 1, threadId: null,
            ...(id === 'settings' ? { tracker: { open: true, serial: 1, page: 'settings' as const,
              action: 'pt:pref:enabled:0:3' as const } } : { disableRequest: 3 }) };
        },
        async settingsOnly() { return { available: true, action: 'pt:pref:enabled:1:4' }; },
        async present() { return { accepted: true, visible: false }; },
        async dispose() {},
      };
    },
  };
  const maintenance = { view: () => view, dispatch: (action: MaintenanceAction) => actions.push(action) };
  const session = new DesktopSession(desktop, maintenance, () => new Companion(desktop,
    async () => assert.fail('Unexpected resolver'), undefined, undefined, undefined, undefined,
    undefined, undefined, maintenance));
  t.after(() => session.stop());
  await session.poll();
  view = settings(false, 4);
  await session.poll();
  assert.deepEqual(actions, ['pt:pref:enabled:0:3', 'pt:pref:enabled:1:4']);
});

test('a live pause drains both panes, preserves the settings shell and forgets the previous identity', async t => {
  let view = settings(true, 0);
  let owner = 'first', attached = 0, reads = 0, starts = 0, clears = 0, radarTicks = 0, radarStops = 0;
  const observed: string[] = [], mode: boolean[] = [], threads: string[] = [];
  const page: Page = {
    async sample() {
      reads++;
      return {
        state: 'identified', revision: 1, threadId: 'main', quotaOwner: { binding: owner, member: owner },
        panes: [{ state: 'identified', revision: 2, threadId: 'side', paneId: 1 }],
      };
    },
    async settingsOnly(only) { mode.push(only); return { available: true }; },
    async present() { return { accepted: true, visible: true }; },
    async dispose() {},
  };
  const desktop: Desktop = {
    list: async () => ['first'],
    async attach() { attached++; return page; },
  };
  const maintenance = { view: () => view, dispatch() {} };
  const session = new DesktopSession(desktop, maintenance, () => {
    starts++;
    const radar = new ResetRadar();
    return new Companion(desktop, async thread => {
      threads.push(thread);
      return { state: 'unavailable' };
    }, {
      sample: () => ({ state: 'loading' }),
      observe: (_changed, _snapshot, next) => { if (next) observed.push(next.member!); },
      clear: () => { clears++; },
    }, {
      tick: () => { radarTicks++; }, view: () => radar.view(), refresh() {}, stop: () => { radarStops++; },
    });
  });
  t.after(() => session.stop());
  await session.poll();
  assert.deepEqual(threads, ['main', 'side']);
  view = settings(false, 1);
  session.requestTick();
  assert.equal((await session.poll()).settingsOnly, 1);
  owner = 'replacement';
  await session.poll();
  assert.deepEqual([starts, reads, clears, radarTicks, radarStops], [1, 1, 1, 1, 1]);
  assert.deepEqual(threads, ['main', 'side']);
  view = settings(true, 2);
  assert.equal((await session.poll()).settingsOnly, undefined);
  assert.deepEqual([starts, reads, attached], [2, 2, 1]);
  assert.deepEqual(mode, [true, true, false]);
  assert.deepEqual(observed, ['first', 'replacement']);
  assert.deepEqual(threads, ['main', 'side', 'main', 'side']);
});

test('a failed target scan does not leave previously attached windows running during pause', async t => {
  let view = settings(true, 0), scanning = true;
  const paused: string[] = [];
  const desktop: Desktop = {
    async list() {
      if (!scanning) throw new Error('Lost target list');
      return ['a', 'b'];
    },
    async attach(id) {
      return {
        async sample() { return { state: 'no-composer', revision: 1, threadId: null }; },
        async settingsOnly(only) {
          assert.equal(only, true);
          paused.push(id);
          return { available: true };
        },
        async present() { return { accepted: true, visible: false }; },
        async dispose() {},
      };
    },
  };
  const session = new DesktopSession(desktop, { view: () => view, dispatch() {} },
    () => new Companion(desktop, async () => assert.fail('Unexpected resolver')));
  t.after(() => session.stop());
  await session.poll();
  view = settings(false, 1);
  scanning = false;
  await assert.rejects(session.poll(), /Lost target list/);
  assert.deepEqual(paused.sort(), ['a', 'b']);
  scanning = true;
  assert.deepEqual(await session.poll(), { windows: 2, counts: {}, settingsOnly: 2 });
});

test('resume waits for each mode acknowledgement before sampling that window and retries only missing receipts', async t => {
  let view = settings(false, 0), ready = false;
  const resumed: string[] = [], sampled: string[] = [], attached: string[] = [];
  const desktop: Desktop = {
    list: async () => ['a', 'b'],
    async attach(id) {
      attached.push(id);
      return {
        async sample() {
          sampled.push(id);
          return { state: 'no-composer', revision: 1, threadId: null };
        },
        async settingsOnly(only) {
          if (!only) resumed.push(id);
          return { available: only || id === 'a' || ready };
        },
        async present() { return { accepted: true, visible: false }; },
        async dispose() {},
      };
    },
  };
  const session = new DesktopSession(desktop, { view: () => view, dispatch() {} },
    () => new Companion(desktop, async () => assert.fail('Unexpected resolver')));
  t.after(() => session.stop());
  await session.poll();
  view = settings(true, 1);
  assert.deepEqual((await session.poll()).counts, { 'no-composer': 1, switching: 1 });
  assert.deepEqual(sampled, ['a']);
  ready = true;
  assert.deepEqual((await session.poll()).counts, { 'no-composer': 2 });
  assert.deepEqual(resumed, ['a', 'b', 'b']);
  assert.deepEqual(attached, ['a', 'b']);
});

test('the isolated settings bridge avoids the main-world usage observer until explicitly resumed', async t => {
  const events: string[] = [];
  let available = true;
  const adapter = desktop(async <T>(method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'session' } as T;
    if (method === 'Target.detachFromTarget') return {} as T;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://local' } } } as T;
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 } as T;
    if (method === 'Runtime.callFunctionOn' || method === 'Runtime.releaseObject') {
      events.push(String(params?.functionDeclaration ?? method));
      return { result: { value: null } } as T;
    }
    assert.equal(method, 'Runtime.evaluate');
    if (!params?.contextId) {
      events.push('subscribe');
      return { result: { objectId: 'account' } } as T;
    }
    const expression = String(params.expression);
    if (!expression.startsWith('globalThis.__codexPowertoolsBridge')) {
      assert.equal(expression, bridgeScript(8000, 'example', undefined, true));
    }
    return { result: { value: { available } } } as T;
  }, 8000, undefined, 'example', () => assert.fail('Unexpected radar preload'));
  const page = await adapter.attach('page', true);
  t.after(() => page.dispose());
  assert.ok(page.settingsOnly);
  await page.settingsOnly(true, settings(false, 1));
  await assert.rejects(page.sample(), /disabled/);
  available = false;
  assert.equal((await page.settingsOnly(false, settings(true, 2))).available, false);
  await assert.rejects(page.sample(), /disabled/);
  assert.deepEqual(events, []);
  available = true;
  await page.settingsOnly(false, settings(true, 2));
  await page.sample();
  await page.settingsOnly(true, settings(false, 3));
  await page.settingsOnly(true, settings(false, 3));
  assert.equal(events.length, 4);
  assert.equal(events[0], 'subscribe');
  assert.match(events[1]!, /this.read/);
  assert.match(events[2]!, /this.dispose/);
  assert.equal(events[3], 'Runtime.releaseObject');
});

test('resuming after a silent account change requires new desktop identity evidence', async t => {
  let view = settings(false, 0);
  let recoveries = 0;
  const page: Page = {
    async sample() {
      return { state: 'no-thread', revision: 1, threadId: null, quotaEpoch: 0, ownerRevision: 0 };
    },
    async present() { return { accepted: true, visible: true }; },
    async settingsOnly() { return { available: true }; },
    async dispose() {},
  };
  const desktop: Desktop = { list: async () => ['document'], attach: async () => page };
  const session = new DesktopSession(desktop, { view: () => view, dispatch() {} },
    () => new Companion(desktop, async () => assert.fail('Unexpected resolver'), {
      sample: () => ({ state: 'identity' }), clear() {},
      recover() { recoveries++; return { state: 'loading' }; },
    }));
  t.after(() => session.stop());
  await session.poll();
  view = settings(true, 1);
  await session.poll();
  await session.poll();
  assert.equal(recoveries, 0, 'Do not infer the current account from a CLI account on resume');
});

test('real workers advertise settings support and pass both disabled handover probes on an isolated pipe', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pt-worker-settings-'));
  const events: string[] = [];
  const abort = new AbortController();
  const pipe: DesktopPipe = {
    signal: abort.signal,
    close: () => abort.abort(),
    async rpc<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'app', type: 'page', url: 'app://fixture/' }] } as T;
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'doc' } as T;
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://fixture/' } } } as T;
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 } as T;
      if (method === 'Target.detachFromTarget') return {} as T;
      if (method === 'Runtime.evaluate' && params?.contextId === 1) {
        const source = String(params.expression);
        if (source.startsWith('globalThis.__codexPowertoolsBridge.settingsOnly(...[true,')) {
          events.push('probe');
          return { result: { value: { available: true } } } as T;
        }
        if (source.startsWith('globalThis.__codexPowertoolsBridge?.dispose()')) events.push('dispose');
        else if (source.startsWith('(() => {') && source.endsWith(',true); })();true')) events.push('shell');
        else events.push('unexpected evaluation');
        return { result: { value: true } } as T;
      }
      events.push('unexpected ' + method);
      throw new Error('Business observer in settings-only mode');
    },
  };
  const center = new UpdateCenter(home, async () => assert.fail('No network'), {});
  const start = () => workerRuntime(new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url),
    { pipe, home }, center);
  const app = new Supervisor(start());
  t.after(async () => {
    await app.stop();
    pipe.close();
    await center.close();
    await rm(home, { recursive: true, force: true });
  });
  await center.act('pt:pref:enabled:0:0');
  assert.equal(center.view().preferences?.enabled, false);
  assert.deepEqual(await app.start(), { windows: 1, settingsOnly: 1, counts: {} });
  assert.equal(await app.replace(start()), 'updated');
  assert.deepEqual(events, ['shell', 'probe', 'probe', 'dispose', 'shell', 'probe', 'probe']);
});
