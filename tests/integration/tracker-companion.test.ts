import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { Supervisor } from '../../scripts/worker-supervisor.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';
import type { Desktop, Page, Presentation, Reading } from '../../src/contracts/desktop-bridge.ts';
import { desktop as connectDesktop, bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import type { LocalView } from '../../src/contracts/local-usage.ts';
import type { Rpc } from '../../src/adapters/desktop/desktop-requests.ts';
import { personalState, readResetSummary } from '../../src/backend/quota/personal-reset.ts';
import { QuotaService } from '../../src/backend/quota/quota-controller.ts';
import { quotaProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import { localOwner } from '../../src/adapters/local-session/usage-index.ts';
import type { QuotaMonitor, QuotaRead } from '../../src/backend/quota/quota-controller.ts';
import type { UsageView } from '../../src/contracts/account-usage.ts';
import { ResetRadar } from '../../src/backend/reset-radar/radar-controller.ts';
import type { RadarView, ResetEvent } from '../../src/contracts/reset-radar.ts';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { makeSession, tempdir, threadA } from '../fixtures/metrics-fixtures.ts';

type Tracker = NonNullable<Reading['tracker']>;

test('one isolated UI and a separate private cache handle are installed and released per page', async () => {
  const evaluations: string[] = [];
  const operations: string[] = [];
  let contexts = 0;
  const rpc: Rpc = async <T>(method: string, params?: Record<string, unknown>, session?: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'session' } as T;
    if (method === 'Target.detachFromTarget') return {} as T;
    assert.equal(session, 'session');
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: 'app://local' } } } as T;
    if (method === 'Page.createIsolatedWorld') {
      contexts++;
      assert.equal(params?.worldName, 'CodexPowertools.DesktopBridge');
      assert.equal(params?.frameId, 'frame');
      return { executionContextId: 23 } as T;
    }
    if (method === 'Runtime.callFunctionOn' || method === 'Runtime.releaseObject') {
      assert.equal(params?.objectId, 'private-cache');
      operations.push(String(params?.functionDeclaration ?? method));
      return { result: { value: null } } as T;
    }
    assert.equal(method, 'Runtime.evaluate');
    assert.ok(params);
    if (params.contextId === undefined) {
      assert.match(String(params.expression), /observeUsageCache/);
      assert.doesNotMatch(String(params.expression), /installBridge|mountDashboard|fetch\(|XMLHttpRequest/);
      assert.equal(params.returnByValue, false);
      return { result: { objectId: 'private-cache' } } as T;
    }
    assert.equal(params?.contextId, 23);
    evaluations.push(String(params?.expression));
    return { result: { value: true } } as T;
  };
  const page = await connectDesktop(rpc, 8000, undefined, 'test-only').attach('demo');
  assert.equal(contexts, 1);
  assert.equal(evaluations.length, 1);
  assert.equal(evaluations[0], bridgeScript(8000, 'test-only'));
  for (const name of ['installBridge', 'mountNavigation', 'mountDashboard', 'mountRadar', 'createDom', 'mountMetrics']) {
    assert.equal(evaluations[0]!.split('function ' + name + '(').length, 2);
  }
  await page.sample();
  await page.dispose();
  assert.equal(operations.length, 3);
  assert.match(operations[0]!, /this.read/);
  assert.match(operations[1]!, /this.dispose/);
  assert.equal(operations[2], 'Runtime.releaseObject');
});

class WindowPage implements Page {
  reading: Reading = { state: 'no-composer', revision: 1, threadId: null };
  tracker: Tracker = { serial: 1, open: true, page: 'radar' };
  last?: Presentation;
  disposed = false;
  mirrored = false;
  async sample() {
    const tracker = { ...this.tracker };
    delete this.tracker.action;
    return { ...this.reading, tracker: tracker.open || tracker.action ? tracker : undefined };
  }
  async present(next: Presentation) {
    this.last = next;
    const radar = this.tracker.open ? next.tracker?.radar : next.publicRadar;
    if (next.tracker?.usage || !this.tracker.open) this.tracker.usageRevision = next.tracker?.usageRevision;
    if (next.tracker?.local || !this.tracker.open) this.tracker.localRevision = next.tracker?.localRevision;
    if (radar) this.reading.radarRevision = this.tracker.radarRevision = radar.revision;
    return { accepted: true, visible: !this.tracker.open, mirrored: this.mirrored };
  }
  async dispose() { this.disposed = true; }
}

function desktop(...windows: WindowPage[]): Desktop & { windows: WindowPage[] } {
  return {
    windows,
    async list() { return this.windows.map((_, i) => String(i)); },
    async attach(id) { return this.windows[Number(id)]!; },
  };
}
const noThread = async (): Promise<never> => assert.fail('An unbound tracker tried to resolve a session');
const ready: QuotaRead = {
  state: 'ready', windows: [{ minutes: 300, remaining: 36, resetsAt: null }],
  verified: { subject: 'private-user', member: 'test-member', personal: readResetSummary({ rateLimitResetCredits: { availableCount: 1 } }) },
};

test('the installed dashboard has page refresh actions and no global refresh or radar switch', () => {
  const script = bridgeScript(8000, 'test-only');
  assert.match(script, /同步雷达/);
  assert.match(script, /刷新本机统计/);
  assert.doesNotMatch(script, /刷新全部|refresh-all/);
  assert.doesNotMatch(script, /雷达设置|关闭雷达|恢复同步|公共预告已关闭|未能保存雷达开关/);
});

test('only open settings tabs receive maintenance data and can dispatch pt actions directly, even before login', async t => {
  const a=new WindowPage(), b=new WindowPage();
  const actions:string[]=[];
  const app=new Companion(desktop(a,b),noThread,undefined,undefined,undefined,undefined,undefined,undefined,{
    dispatch:action=>actions.push(action),
    view:()=>({source:'source',activeVersion:'0.5.0',channel:'main',density:'standard',
      local:true,eligible:true,watching:false,phase:'idle',components:['desktop','cli']}),
  });
  t.after(()=>app.stop());
  a.tracker.page='settings';
  a.tracker.action='pt:check';
  b.tracker.action='pt:channel:dev';
  await app.tick();
  assert.deepEqual(actions,['pt:check']);
  assert.equal(a.last?.tracker?.settings?.channel,'main');
  assert.equal(b.last?.tracker?.settings,undefined);
  b.tracker.page='settings';
  await app.tick();
  assert.deepEqual(a.last?.tracker?.settings,b.last?.tracker?.settings);
  a.tracker.open=false;
  a.tracker.action='pt:channel:dev';
  await app.tick();
  assert.deepEqual(actions,['pt:check']);
});

test('chat notifications expose only the public version, and can only defer that exact release', async t => {
  const page = new WindowPage();
  page.tracker.open = false;
  page.reading.state = 'no-thread';
  const actions:string[]=[];
  let phase:'ready'|'applying'='ready';
  const app=new Companion(desktop(page),noThread,undefined,undefined,undefined,undefined,undefined,undefined,{
    dispatch:action=>actions.push(action),
    view:()=>({source:'source',activeVersion:'0.5.0',channel:'main',density:'standard',
      local:true,eligible:true,watching:true,phase,components:['desktop','cli'],
      available:{version:'0.5.1',channel:'main',notes:'never relay',token:'settings only'}}),
  });
  t.after(()=>app.stop());
  await app.tick();
  assert.deepEqual(page.last?.updateNotice,{version:'0.5.1',channel:'main',source:true});
  assert.equal(page.last?.tracker,undefined);
  page.reading.state='no-composer';
  page.reading.radarAvailable=true;
  page.last=undefined;
  await app.tick();
  assert.equal((page.last as Presentation | undefined)?.updateNotice?.version,'0.5.1');
  page.tracker.action='pt:confirm:forged';
  page.reading.deferUpdate='0.5.2';
  await app.tick();
  assert.deepEqual(actions,[]);
  page.reading.deferUpdate='0.5.1';
  await app.tick();
  assert.deepEqual(actions,['pt:later:0.5.1']);
  assert.equal((page.last as Presentation | undefined)?.updateNotice,null);
  phase='applying';
  page.reading.deferUpdate='0.5.1';
  await app.tick();
  assert.deepEqual(actions,['pt:later:0.5.1','pt:later:0.5.1']);
  delete page.reading.deferUpdate;
  await app.tick();
  assert.equal((page.last as Presentation | undefined)?.updateNotice,null);
});

test('closing the last tracker keeps shared reads alive until the last eligible window leaves or the worker stops', async t => {
  const utility = new WindowPage(), a = new WindowPage(), b = new WindowPage();
  a.reading.state = b.reading.state = 'no-thread';
  utility.tracker.open = a.tracker.open = b.tracker.open = false;
  const requests: AbortSignal[] = [];
  const radar = new ResetRadar({ fetch: async (_url, init) => {
    const signal = init!.signal!;
    requests.push(signal);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } });
  const display = desktop(utility);
  const app = new Companion(display, noThread, undefined, radar);
  t.after(() => app.stop());
  await app.tick();
  assert.equal(requests.length, 0);
  display.windows.push(a, b);
  await app.tick();
  assert.equal(requests.length, 2);
  a.tracker.open = true;
  await app.tick();
  assert.equal(radar.view().loading, true);
  b.tracker.open = true;
  await app.tick();
  a.tracker.open = false;
  await app.tick();
  assert.ok(requests.every(signal => !signal.aborted));
  b.tracker.open = false;
  await app.tick();
  assert.ok(requests.every(signal => !signal.aborted));
  display.windows.pop();
  await app.tick();
  assert.ok(requests.every(signal => !signal.aborted));
  display.windows.pop();
  await app.tick();
  assert.ok(requests.every(signal => signal.aborted));
  await app.tick();
  assert.equal(requests.length, 2);
  const next = new WindowPage();
  next.reading.state = 'no-thread';
  next.tracker.open = false;
  display.windows.push(next);
  await app.tick();
  assert.equal(requests.length, 4);
  assert.ok(requests.slice(2).every(signal => !signal.aborted));
  await app.stop();
  assert.ok(requests.every(signal => signal.aborted));
});

test('a sidebar without a composer is preloaded, but a remaining utility page cannot keep the network alive', async t => {
  const sidebar = new WindowPage();
  sidebar.tracker.open = false;
  sidebar.reading.radarAvailable = true;
  const signals: AbortSignal[] = [];
  const radar = new ResetRadar({ fetch: async (_url, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const app = new Companion(desktop(sidebar), noThread, undefined, radar);
  t.after(() => app.stop());
  await app.tick();
  assert.equal(signals.length, 2);
  assert.equal(sidebar.last?.publicRadar?.loading, true);
  assert.equal(sidebar.last?.quota, undefined);
  sidebar.reading.radarAvailable = false;
  await app.tick();
  assert.ok(signals.every(signal => signal.aborted));
  await app.tick();
  assert.equal(signals.length, 2);
});

test('bound chats and drafts share background status every two minutes, foreground every minute, history every 15', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'synthetic');
  const chat = new WindowPage(), draft = new WindowPage();
  chat.reading = { state: 'identified', threadId: threadA, revision: 1 };
  draft.reading.state = 'no-thread';
  chat.tracker.open = draft.tracker.open = false;
  const start = Date.UTC(2026, 11, 20), minute = 60_000;
  let now = start;
  const status: number[] = [], history: number[] = [], personal: string[] = [];
  const refresh = Promise.withResolvers<void>();
  const event = { id: '123', reset_type: 'regular', announced_at: new Date(start).toISOString(),
    text: 'public event', source: { type: 'observed' } };
  const radar = new ResetRadar({ now: () => now, fetch: async url => {
    const elapsed = (now - start) / minute;
    if (String(url) === 'https://codex-resets.com/api/v1/status') {
      status.push(elapsed);
      if (elapsed === 2) await refresh.promise;
      return Response.json({ meta: { generated_at: new Date(now).toISOString() },
        data: { latest_reset: event, stats: { total: 1 }, scheduled_reset: null, active_watch: null } });
    }
    if (String(url) !== 'https://codex-resets.com/api/v1/resets?limit=100') return new Response(null, { status: 404 });
    history.push(elapsed);
    return Response.json({ data: [event], pagination: { has_more: false } });
  } });
  const quota: QuotaMonitor = {
    sample: () => ({ state: 'loading' }), clear() {},
    personal(trigger) { if (trigger) personal.push(trigger); return personalState('ready'); },
  };
  const app = new Companion(desktop(chat, draft), id => resolveThread(id, home), quota, radar);
  t.after(() => app.stop());
  async function at(minutes: number) {
    now = start + minutes * minute;
    await app.tick();
    await radar.settled();
    await app.tick();
  }
  await at(0);
  assert.equal(chat.last?.label, 'synthetic');
  assert.equal(radar.view().complete, true);
  for (const page of [chat, draft]) {
    assert.equal(page.last?.tracker, undefined);
    assert.equal(page.reading.radarRevision, radar.view().revision);
  }
  await app.tick();
  for (const page of [chat, draft]) assert.equal(page.last?.publicRadar, undefined);
  // One renderer lost its cache. Only that document should get the full payload again.
  delete draft.reading.radarRevision;
  await app.tick();
  assert.equal(chat.last?.publicRadar, undefined);
  assert.equal(draft.last?.publicRadar?.history[0]?.id, '123');
  assert.equal(draft.last?.publicRadar?.revision, radar.view().revision);
  await at(1);
  const cached = radar.view().revision;
  now = start + 2 * minute;
  await app.tick();
  await app.tick();
  for (const page of [chat, draft]) {
    assert.equal(page.last?.publicRadar, undefined); // keep a usable snapshot during revalidation
    assert.equal(page.reading.radarRevision, cached);
  }
  refresh.resolve();
  await at(2);
  assert.ok(radar.view().revision > cached);
  assert.deepEqual(status, [0, 2]);
  assert.deepEqual(history, [0]);
  assert.deepEqual(personal, []);
  chat.tracker.open = true;
  await app.tick();
  assert.equal(chat.last?.tracker?.serial, chat.tracker.serial);
  assert.equal(chat.last?.tracker?.radar, undefined); // the closed page already cached this revision
  assert.equal(chat.last?.publicRadar, undefined);
  await at(3);
  await at(4);
  assert.deepEqual(status, [0, 2, 3, 4]);
  assert.equal(chat.tracker.radarRevision, radar.view().revision);
  assert.equal(draft.reading.radarRevision, radar.view().revision);
  chat.tracker.open = false;
  for (let n = 5; n <= 15; n++) await at(n);
  assert.deepEqual(status, [0, 2, 3, 4, 6, 8, 10, 12, 14]);
  assert.deepEqual(history, [0, 15]);
  assert.deepEqual(personal, []); // public foreground cadence never adds a quota read
});

test('both windows stay in sync without a switch, including after a legacy disable message', async t => {
  const a = new WindowPage(), b = new WindowPage();
  a.reading.state = b.reading.state = 'no-thread';
  a.tracker.open = b.tracker.open = false;
  let calls = 0, now = Date.UTC(2026, 11, 20);
  const radar = new ResetRadar({ now: () => now, fetch: async url => {
    calls++;
    if (String(url).endsWith('/status')) return Response.json({ meta: { generated_at: new Date(now).toISOString() },
      data: { latest_reset: null, stats: { total: 0 }, scheduled_reset: null, active_watch: null } });
    return Response.json({ data: [], pagination: { has_more: false } });
  } });
  const app = new Companion(desktop(a, b), noThread, undefined, radar);
  t.after(() => app.stop());
  await app.tick();
  await radar.settled();
  await app.tick();
  assert.equal(calls, 2);
  assert.equal(a.reading.radarRevision, radar.view().revision);
  assert.equal(b.reading.radarRevision, radar.view().revision);
  a.tracker.open = true;
  Object.assign(a.tracker, { action: 'disable' });
  await app.tick();
  assert.equal(radar.view().updatedAt, now);
  a.tracker.open = false;
  now += 2 * 60_000;
  await app.tick();
  await radar.settled();
  await app.tick();
  assert.equal(calls, 3);
  assert.equal(radar.view().updatedAt, now);
  assert.equal(a.reading.radarRevision, radar.view().revision);
  assert.equal(b.reading.radarRevision, radar.view().revision);
});

test('a draft and a composerless page share one detail read, one public sync and independent presentations', async t => {
  const draft = new WindowPage(), other = new WindowPage();
  draft.reading.state = 'no-thread';
  draft.reading.quotaOwner = other.reading.quotaOwner = { binding: 'private-owner', member: 'test-member' };
  draft.tracker.action = 'verify';
  other.tracker.serial = 7;
  const display = desktop(draft, other);
  const job = Promise.withResolvers<QuotaRead>();
  const details: boolean[] = [];
  let clock = 0;
  const quota = new QuotaService({
    stamp: () => 'private-stamp', binding: () => 'private-owner',
    read(_signal, _snapshot, detailed) { details.push(!!detailed); return job.promise; },
  }, () => clock);
  const requests: { url: string; options?: RequestInit }[] = [];
  const radar = new ResetRadar({ now: () => clock, fetch: async (url, options) => {
    requests.push({ url: String(url), options });
    return new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
  } });
  const app = new Companion(display, noThread, quota, radar);
  t.after(() => app.stop());
  const initial = await app.tick();
  assert.deepEqual(initial.counts, { 'no-composer': 2 });
  assert.deepEqual(details, [true]);
  assert.equal(draft.last?.tracker?.personal?.state, 'loading');
  assert.equal(draft.last?.tracker?.serial, 1);
  assert.equal(other.last?.tracker?.serial, 7);
  assert.equal(other.last?.quota, undefined);
  assert.deepEqual(requests.map(r => r.url).sort(), [
    'https://codex-resets.com/api/v1/resets?limit=100', 'https://codex-resets.com/api/v1/status',
  ]);
  for (const { options } of requests) {
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.body, undefined);
    assert.doesNotMatch(JSON.stringify(options), /private|account|quota|thread/i);
  }
  job.resolve(ready); await flush(); await app.tick();
  const synced = draft.last?.tracker;
  assert.equal(synced?.radar, undefined); // same revision
  assert.equal(synced?.quota.state, 'ready');
  assert.equal(draft.last?.quota, undefined);
  assert.equal(other.last?.tracker?.personal?.availableCount, 1);
  assert.deepEqual(draft.last?.tracker?.personal, other.last?.tracker?.personal);
  assert.doesNotMatch(JSON.stringify([initial, draft.last, other.last]), /private|verified":/);
  draft.mirrored = true;
  await app.tick();
  for (let i = 0; i < 6; i++) {
    clock += 60_000;
    await app.tick();
  }
  assert.deepEqual(details, [true]); // native following, tracker TTL is not a poll interval
  assert.equal(requests.length, 2);
  display.windows.pop();
  await app.tick();
  assert.equal(other.disposed, true);
  assert.equal(requests.some(r => r.options?.signal?.aborted), false);
  draft.tracker.action = 'refresh';
  await app.tick();
  assert.equal(draft.last?.tracker?.personal?.availableCount, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(details, [true]);
  display.windows.pop();
  await app.tick();
  assert.equal(requests.every(r => r.options?.signal?.aborted), true);
  assert.equal(quota.personal().checkedAt, null);
});

function entry(id: string, at: number): ResetEvent {
  return { id, at, source: 'primary', kind: 'regular', observed: false, url: null, text: 'synthetic' };
}

test('one-shot owners isolate two members of one workspace on both surfaces', async t => {
  const page = (member: string) => {
    const p = new WindowPage();
    p.reading = { state: 'no-thread', revision: 1, threadId: null, quotaEpoch: 0,
      quotaOwner: { binding: 'team', member } };
    return p;
  };
  const a = page('A'), b = page('B'), display = desktop(a);
  let member = 'A';
  const quota = new QuotaService({
    stamp: () => 'stable', binding: () => 'team',
    async read() {
      const first = member === 'A';
      return { state: 'ready', windows: [{ minutes: 300, remaining: first ? 80 : 10, resetsAt: null }],
        verified: { subject: member, member, personal: readResetSummary({
          rateLimitResetCredits: { availableCount: first ? 2 : 0 }, ordinaryUsageAllowed: first }) } };
    },
  });
  const app = new Companion(display, noThread, quota);
  t.after(() => app.stop());
  const settle = async (p: WindowPage) => {
    await app.tick();
    delete p.reading.quotaOwner;
    for (let i = 0; i < 3; i++) { await flush(); await app.tick(); }
  };
  await settle(a);
  assert.equal(a.last?.tracker?.personal?.availableCount, 2);
  member = 'B';
  display.windows.push(b);
  await settle(b);
  assert.equal(a.last?.personalPreview, undefined);
  assert.equal(b.last?.personalPreview?.ordinaryUsageAllowed, false);
  assert.equal(b.last?.tracker?.personal?.ordinaryUsageAllowed, false);
  assert.equal(b.last?.tracker?.personal?.availableCount, 0);
  assert.deepEqual([a.last?.tracker?.personal?.availableCount, a.last?.tracker?.personal?.ordinaryUsageAllowed,
    a.last?.quota, a.last?.tracker?.quota.state, !!a.last?.canMirror], [null, null, undefined, 'identity', false]);
  a.tracker.open = b.tracker.open = false;
  a.reading.quotaSnapshot = { binding: 'team', member: 'A',
    primary: { windowDurationMins: 300, usedPercent: 99, resetsAt: null } };
  await app.tick();
  assert.equal(a.last?.personalPreview, undefined);
  assert.equal(b.last?.personalPreview?.availableCount, 0);
  assert.equal(b.last?.quota?.state, 'ready');
  assert.equal(b.last?.quota?.windows[0]?.remaining, 10);
  b.reading.quotaEpoch = 1; // logout without a replacement owner
  await app.tick();
  await app.tick();
  assert.equal(b.last?.personalPreview, undefined);
  assert.equal(a.last?.personalPreview, undefined);
  assert.equal(quota.personal().checkedAt, null);
  member = 'A';
  delete a.reading.quotaSnapshot;
  a.reading.quotaEpoch = 2;
  a.reading.quotaOwner = { binding: 'team', member };
  await settle(a);
  assert.equal((a.last as Presentation).personalPreview?.availableCount, 2);
  assert.equal(b.last?.personalPreview, undefined);
  assert.equal(quota.personal().countChange, null);
});

function tracking(...windows: WindowPage[]) {
  const requests: string[] = [];
  let refreshes = 0;
  const quota: QuotaMonitor = {
    personal(trigger) { if (trigger) requests.push(trigger); return personalState('ready'); },
    sample: () => ({ state: 'loading' }), clear() {},
  };
  const data: RadarView = {
    ...new ResetRadar().view(), complete: true, source: 'primary', history: [entry('a', 1)],
  };
  const radar = {
    view: () => data, tick() {}, stop() {}, refresh() { refreshes++; },
  };
  const app = new Companion(desktop(...windows), noThread, quota, radar);
  return { app, data, requests, refreshes: () => refreshes };
}

test('only a new execution can trigger one automatic check across windows, never a forecast or correction', async t => {
  const a = new WindowPage(), b = new WindowPage();
  a.reading.state = b.reading.state = 'no-thread';
  const { app, data, requests, refreshes } = tracking(a, b);
  t.after(() => app.stop());
  await app.tick();
  assert.deepEqual(requests, []);
  requests.length = 0;
  a.tracker.action = 'refresh';
  data.scheduled = { ...entry('schedule', 3), deadline: 5, conflict: false };
  await app.tick();
  assert.equal(refreshes(), 1);
  data.history = [entry('a', 2)]; // corrected timestamp, same post
  await app.tick();
  assert.deepEqual(requests, []);
  data.history = [entry('b', 4), ...data.history];
  await app.tick();
  await app.tick();
  assert.deepEqual(requests, ['event']);
  data.history = [entry('old', 3)];
  await app.tick();
  assert.deepEqual(requests, ['event']);
  a.tracker.open = b.tracker.open = false;
  data.history = [{ ...entry('c', 6), kind: 'banked' }];
  data.revision++;
  await app.tick();
  assert.equal(b.last?.publicRadar?.history[0]?.id, 'c');
  assert.equal(b.last?.tracker, undefined);
  assert.deepEqual(requests, ['event', 'event']); // a new actual record also checks in the background
  a.tracker = { open: true, serial: 3, action: 'verify', page: 'radar' };
  await app.tick();
  assert.deepEqual(requests, ['event', 'event', 'manual']);
  a.tracker.page = 'overview';
  await app.tick();
  data.history = [entry('d', 8)];
  await app.tick();
  assert.deepEqual(requests, ['event', 'event', 'manual', 'event']);
});

test('late, incomplete, stale or fallback snapshots never initiate a private check', async t => {
  for (const patch of [
    { loading: true }, { stale: true }, { syncFailed: true }, { complete: false }, { error: 'offline' },
    { source: 'backup' }, { source: null },
  ] satisfies Partial<RadarView>[]) {
    const { app, data, requests } = tracking(new WindowPage());
    t.after(() => app.stop());
    await app.tick();
    Object.assign(data, patch);
    data.history = [entry('b', 4), ...data.history];
    await app.tick();
    assert.deepEqual(requests, [], JSON.stringify(patch));
  }
});

test('a login switch between sampling and presentation never labels old quota with a new generation', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'synthetic');
  for (const state of ['identified', 'no-thread'] as const) {
    const page = new WindowPage();
    page.tracker.open = false;
    page.reading = { state, revision: 1, threadId: state === 'identified' ? threadA : null };
    let generation = 0;
    const quota: QuotaMonitor = {
      get generation() { return generation; },
      permits: () => true,
      sample: () => ({ state: 'ready', windows: [{ minutes: 300, remaining: 91, resetsAt: null }], checkedAt: 1 }),
      tracker() {
        // Invalidation was detected on the final metadata check.
        generation++;
        return { quota: { state: 'loading' }, personal: personalState('idle') };
      },
      clear() {},
    };
    const app = new Companion(desktop(page), id => resolveThread(id, home), quota);
    t.after(() => app.stop());
    await app.tick();
    assert.equal(page.last?.quotaGeneration, 1);
    assert.equal(page.last?.tracker, undefined);
    assert.equal(page.last?.quota?.state, 'loading');
  }
});

test('an open tracker ignores chat IDs, pending turns, Git and footer refreshes even in mixed readings', async t => {
  for (const state of ['identified', 'no-thread', 'no-composer'] as const) {
    const page = new WindowPage();
    page.reading = { state, revision: 1, threadId: state === 'identified' ? threadA : null,
      pending: state === 'no-thread' ? { threadId: threadA, turnId: 'demo' } : undefined,
      gitAction: { kind: 'list', seq: 1 }, refreshQuota: true, quotaEpoch: 0, ownerRevision: 0 };
    page.mirrored = true;
    let samples = 0, lookups = 0;
    const recoveries: boolean[] = [];
    const quota: QuotaMonitor = {
      generation: 1,
      sample() { samples++; return { state: 'loading' }; },
      recover(manual) { recoveries.push(manual); return { state: 'loading' }; },
      tracker: () => ({ quota: { state: 'ready', windows: ready.windows, checkedAt: 1 }, personal: personalState('idle') }),
      clear() {},
    };
    const app = new Companion(desktop(page), async () => { lookups++; return { state: 'not-found' }; }, quota);
    t.after(() => app.stop());
    assert.deepEqual(await app.tick(), { windows: 1, counts: { 'no-composer': 1 }, mirrored: 1 });
    assert.deepEqual([lookups, samples, recoveries], [0, 0, [false]]);
    assert.equal(page.last?.threadId, null);
    assert.equal(page.last?.label, null);
    assert.equal(page.last?.metrics, undefined);
    assert.equal(page.last?.git, undefined);
    assert.equal(page.last?.quota, undefined);
    assert.equal(page.last?.quotaGeneration, 1);
    assert.equal(page.last?.tracker?.quota.state, 'ready');
  }
});

test('closing the entire companion cancels a tracker-only verification and ignores a late account reply', async () => {
  const page = new WindowPage();
  const job = Promise.withResolvers<QuotaRead>();
  page.reading.quotaOwner = { binding: 'private-owner', member: 'test-member' };
  let pending: AbortSignal | undefined;
  const quota = new QuotaService({
    stamp: () => 'test', read(signal) { pending = signal; return job.promise; },
  });
  const app = new Companion(desktop(page), noThread, quota);
  await app.tick();
  assert.equal(pending?.aborted, false);
  await app.stop();
  assert.equal(page.disposed, true);
  assert.equal(pending?.aborted, true);
  job.resolve(ready); await flush();
  assert.equal(quota.personal().checkedAt, null);
  assert.throws(() => app.tick(), /stopped/);
});

test('opening the tracker retires a binding and closing it requires a fresh lookup, even for the same revision', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'synthetic');
  const page = new WindowPage();
  page.reading = { state: 'identified', threadId: threadA, revision: 1 };
  page.tracker.open = false;
  let lookups = 0;
  const app = new Companion(desktop(page), id => { lookups++; return resolveThread(id, home); });
  t.after(() => app.stop());
  assert.deepEqual((await app.tick()).counts, { bound: 1 });
  page.tracker.open = true;
  const standalone = await app.tick();
  assert.deepEqual(standalone.counts, { 'no-composer': 1 });
  assert.equal(standalone.readings, undefined);
  assert.equal(lookups, 1);
  page.tracker.open = false;
  const visible = await app.tick();
  assert.deepEqual(visible.counts, { bound: 1 });
  assert.equal(lookups, 2);
  const runtime = (summary: Summary) => ({
    async prepare() {}, async pause() {}, async close() {}, async tick() { return summary; },
  });
  const host = new Supervisor(runtime(standalone));
  assert.equal(await host.replace(runtime(visible)), 'updated');
  assert.equal(await host.replace(runtime({ windows: 1, counts: { 'bound-hidden': 1 } })), 'rolled-back');
  await host.stop();
});

test('closed same-owner drafts coalesce light checks, withhold unbound pages and cancel on last owner loss', async t => {
  const a = new WindowPage(), b = new WindowPage(), unknown = new WindowPage();
  for (const p of [a, b, unknown]) {
    p.tracker.open = false;
    p.reading.state = 'no-thread';
    p.mirrored = true;
  }
  const display = desktop(unknown);
  let clock = 100_000;
  const jobs: { detailed: boolean; signal: AbortSignal; done: (result: QuotaRead) => void }[] = [];
  const service = new QuotaService({
    stamp: () => 'demo', binding: () => 'team',
    read(signal, _, detailed = false) { return new Promise(done => jobs.push({ detailed, signal, done })); },
  }, () => clock);
  const app = new Companion(display, noThread, service);
  t.after(() => app.stop());
  await app.tick();
  assert.equal(jobs.length, 0);
  a.reading.quotaOwner = b.reading.quotaOwner = { binding: 'team', member: 'test-member' };
  display.windows.push(a, b);
  await app.tick();
  delete a.reading.quotaOwner;
  delete b.reading.quotaOwner;
  assert.deepEqual(jobs.map(j => j.detailed), [false]);
  jobs[0]!.done(ready); await flush();
  const status = await app.tick();
  assert.doesNotMatch(JSON.stringify(status), /private|member|availableCount|ordinaryUsageAllowed/);
  assert.equal(unknown.last?.personalPreview, undefined);
  assert.equal(unknown.last?.quota?.state, 'identity');
  assert.deepEqual(a.last?.personalPreview, b.last?.personalPreview);
  assert.deepEqual(a.last?.personalPreview, { state: 'ready', availableCount: 1, ordinaryUsageAllowed: null,
    checkedAt: clock, validUntil: clock + 900_000 });
  assert.equal(a.last?.tracker, undefined);
  clock += 599_999;
  await app.tick();
  assert.equal(jobs.length, 1);
  clock++;
  await app.tick();
  assert.deepEqual(jobs.map(j => j.detailed), [false, false]);
  display.windows.splice(1);
  await app.tick();
  assert.ok(jobs[1]?.signal.aborted);
  jobs[1]!.done(ready); await flush();
  assert.equal(service.personal().checkedAt, null);
  assert.equal(unknown.last?.personalPreview, undefined);
});

test('hot attach to an already logged-in chat recovers both surfaces without a replayed desktop account event', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'existing');
  const page = new WindowPage();
  page.reading = { state: 'identified', threadId: threadA, revision: 1, quotaEpoch: 0, ownerRevision: 0, checkingOwner: false };
  page.tracker.open = false;
  const calls: boolean[] = [];
  const service = new QuotaService({
    stamp: () => 'same', binding: () => 'team',
    async read(_signal, _snapshot, detailed) { calls.push(!!detailed); return ready; },
  });
  const app = new Companion(desktop(page), id => resolveThread(id, home), service);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  const footer = page.last?.quota?.state;
  const first = page.last?.personalPreview?.availableCount;
  page.tracker.open = true;
  await app.tick();
  const open = page.last?.tracker?.personal?.availableCount;
  page.tracker.action = 'verify';
  await app.tick(); await flush(); await app.tick();
  assert.deepEqual({ calls, footer, first, open, manual: page.last?.tracker?.personal?.state },
    { calls: [false, true], footer: 'ready', first: 1, open: 1, manual: 'ready' });
});

function attachedDraft() {
  const page = new WindowPage();
  page.reading = { state: 'no-thread', threadId: null, revision: 1, quotaEpoch: 0, ownerRevision: 0, checkingOwner: false };
  page.tracker.open = false;
  return page;
}

test('hot attach keeps cached quota local and refuses a different CLI member before or after verification', async t => {
  for (const timing of ['during', 'after']) {
    const page = attachedDraft(), job = Promise.withResolvers<QuotaRead>();
    const now = Date.now(), reset = Math.floor(now / 1000) + 2000;
    const cache = { binding: 'team', member: timing === 'during' ? 'other' : 'test-member', checkedAt: now - 1000,
      primary: { windowDurationMins: 300, usedPercent: 64, resetsAt: reset } };
    page.reading.usageCache = cache;
    page.reading.cacheSubscribed = true;
    const service = new QuotaService({ stamp: () => 'same', binding: () => 'team', read: () => job.promise });
    const app = new Companion(desktop(page), noThread, service);
    t.after(() => app.stop());
    const status = await app.tick();
    assert.equal(status.cacheSubscribed, 1);
    assert.equal(status.cacheReceived, 1);
    assert.equal(page.last?.quota?.state, 'ready');
    assert.equal(page.last?.personalPreview, undefined);
    assert.equal(service.permits(cache), false);
    job.resolve({ ...ready, windows: [{ minutes: 300, remaining: 36, resetsAt: reset }] });
    await flush(); await app.tick();
    if (timing === 'after') {
      assert.ok(page.last?.quota?.state === 'ready' && page.last.quota.fromCache);
      assert.equal(page.last.quota.checkedAt, cache.checkedAt);
      page.reading.usageCache = { ...cache, member: 'other', checkedAt: Date.now() };
      await app.tick();
    }
    assert.equal(page.last?.quota?.state, 'identity', timing);
    assert.equal(page.last?.personalPreview, undefined);
    assert.equal(service.permits(cache), false);
  }
});

test('a failed background read leaves active per-page cache updates enabled and grants no profile', async t => {
  const page = attachedDraft();
  const now = Date.now();
  const cache = { binding: 'team', member: 'test-member', checkedAt: now - 2000,
    primary: { windowDurationMins: 10080, usedPercent: 16, resetsAt: Math.floor(now / 1000) + 2000 } };
  page.reading.usageCache = cache;
  page.reading.cacheSubscribed = true;
  let reads = 0;
  const service = new QuotaService({ stamp: () => 'same', async read() { reads++; return { state: 'network' }; } });
  const app = new Companion(desktop(page), noThread, service);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  page.reading.usageCache = { ...cache, checkedAt: now, primary: { ...cache.primary, usedPercent: 17 } };
  const status = await app.tick();
  assert.ok(page.last?.quota?.state === 'ready' && page.last.quota.fromCache);
  assert.equal(page.last.quota.windows[0]?.remaining, 83);
  assert.equal(page.last.personalPreview, undefined);
  assert.equal(service.permits(cache), false);
  assert.deepEqual([reads, status.cacheChanges, status.cacheLocal], [1, 1, 1]);
  page.reading.quotaEpoch = 1;
  await app.tick();
  assert.equal((page.last as Presentation).quota?.state, 'identity');
});

test('a utility target does not block first binding, but a second chat or account signal still does', async t => {
  for (const other of ['utility', 'draft', 'account', 'opens-during-read']) {
    const page = attachedDraft(), extra = attachedDraft();
    if (other !== 'draft') extra.reading.state = 'no-composer';
    if (other === 'account') extra.reading.quotaEpoch = 1;
    const job = Promise.withResolvers<QuotaRead>();
    let calls = 0;
    const service = new QuotaService({ stamp: () => 'stable', binding: () => 'team',
      async read() { calls++; return job.promise; } });
    const app = new Companion(desktop(extra, page), noThread, service);
    t.after(() => app.stop());
    await app.tick();
    assert.equal(calls, other === 'utility' || other === 'opens-during-read' ? 1 : 0, other);
    if (other === 'opens-during-read') extra.reading.state = 'no-thread';
    job.resolve(ready); await flush(); await app.tick();
    assert.equal(page.last?.quota?.state, other === 'utility' ? 'ready' : 'identity', other);
    assert.equal(extra.last?.personalPreview, undefined);
    assert.notEqual(extra.last?.quota?.state, 'ready');
  }
});

test('the first desktop pair takes over a pending lookup and still rejects a different CLI member', async t => {
  const page = attachedDraft(), job = Promise.withResolvers<QuotaRead>();
  const service = new QuotaService({ stamp: () => 'same', binding: () => 'team', read: () => job.promise });
  const app = new Companion(desktop(page), noThread, service);
  t.after(() => app.stop());
  await app.tick();
  const owner = { binding: 'team', member: 'desktop' };
  Object.assign(page.reading, { ownerRevision: 1, quotaOwner: owner, quotaSnapshot: {
    ...owner, pairedAt: Date.now(), primary: { windowDurationMins: 10080, usedPercent: 16, resetsAt: null },
  } });
  await app.tick();
  const early = page.last?.quota;
  assert.equal(early?.state, 'ready');
  assert.equal(early.windows[0]?.remaining, 84);
  assert.equal(page.last?.personalPreview?.availableCount, null);
  delete page.reading.quotaOwner;
  delete page.reading.quotaSnapshot;
  job.resolve(ready); await flush(); await app.tick();
  assert.equal(page.last?.quota?.state, 'identity');
  assert.equal(page.last?.personalPreview, undefined);
});

test('incomplete startup data cannot authorize a page, but a complete manual retry can', async t => {
  const page = attachedDraft();
  let calls = 0;
  const quota = new QuotaService({
    stamp: () => 'same', binding: () => 'team',
    async read() {
      if (++calls > 1) return ready;
      return { ...ready, verified: { subject: 'incomplete', personal: ready.verified!.personal } };
    },
  });
  const app = new Companion(desktop(page), noThread, quota);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.quota?.state, 'identity');
  assert.equal(page.last?.personalPreview, undefined);
  assert.equal(calls, 1);
  page.reading.refreshQuota = true;
  await app.tick(); await flush();
  delete page.reading.refreshQuota;
  await app.tick();
  assert.equal(calls, 2);
  assert.equal(page.last?.quota?.state, 'ready');
});

test('a failed initial identity check still accepts a manual refresh on the same pristine document', async t => {
  const page = attachedDraft();
  let calls = 0, now = Date.now();
  const quota = new QuotaService({
    stamp: () => 'same', binding: () => calls > 1 ? 'team' : undefined,
    async read() { return ++calls === 1 ? { state: 'identity' } : ready; },
  }, () => now);
  const app = new Companion(desktop(page), noThread, quota);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.quota?.state, 'identity');
  now += 180_000;
  await app.tick(); await flush();
  assert.equal(calls, 1);
  page.reading.refreshQuota = true;
  await app.tick(); await flush();
  delete page.reading.refreshQuota;
  await app.tick();
  assert.equal(calls, 2);
  assert.equal(page.last?.quota?.state, 'ready');
  assert.equal(page.last?.personalPreview?.availableCount, 1);
});

const dailyUsage = (tokens: number): UsageView => ({ state: 'ready', checkedAt: Date.now(),
  days: [{ startDate: '2026-12-20', tokens }] });

test('a late attachment can open the overview with matching desktop cache and recovered member', async t => {
  const page = attachedDraft();
  const owner = { binding: 'team', member: 'test-member' };
  const now = Date.now();
  page.reading.cacheSubscribed = true;
  page.reading.usageCache = { ...owner, checkedAt: now,
    primary: { windowDurationMins: 10080, usedPercent: 32, resetsAt: Math.floor(now / 1000) + 80000 } };
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team', async read() { return ready; } });
  let calls = 0;
  const app = new Companion(desktop(page), noThread, quota, undefined, async actual => {
    assert.deepEqual(actual, owner);
    return dailyUsage(++calls);
  });
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  page.tracker = { open: true, serial: 1, page: 'overview' };
  await app.tick(); await flush(); await app.tick();
  assert.deepEqual([page.last?.tracker?.quota.state, page.last?.tracker?.usage?.state, calls], ['ready', 'ready', 1]);
  await app.tick();
  assert.ok(!page.last?.tracker?.usage);
  delete page.reading.usageCache;
  page.reading.cacheOwner = owner;
  assert.equal((await app.tick()).cacheMatched, 1);
  assert.equal(page.last?.tracker?.usage, undefined);
  delete page.reading.cacheOwner;
  assert.equal((await app.tick()).cacheMatched, undefined);
  assert.equal((page.last as Presentation).tracker?.usage?.state, 'identity');
  assert.equal(calls, 1);
  page.reading.cacheOwner = owner;
  await app.tick(); await flush(); await app.tick();
  assert.equal((page.last as Presentation).tracker?.usage?.state, 'ready');
  assert.equal(calls, 2);
});

test('restoring a membership subscription does not retry a denied usage request', async t => {
  const page = attachedDraft();
  const owner = { binding: 'team', member: 'test-member' };
  page.reading.cacheOwner = owner;
  page.reading.cacheSubscribed = true;
  page.tracker = { open: true, serial: 1, page: 'overview' };
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team', async read() { return ready; } });
  let calls = 0;
  const app = new Companion(desktop(page), noThread, quota, undefined, async () =>
    ++calls === 1 ? { state: 'signed-out' } : dailyUsage(78));
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'signed-out');
  delete page.reading.cacheOwner;
  await app.tick();
  page.reading.cacheOwner = owner;
  await app.tick(); await flush();
  assert.equal(calls, 1);
  page.tracker.action = 'usage';
  await app.tick(); await flush(); await app.tick();
  assert.equal(calls, 2);
  assert.equal(page.last?.tracker?.usage?.state, 'ready');
});

test('a live desktop subscription corroborates only a matching member and revokes late usage results', async t => {
  const page = attachedDraft();
  page.tracker = { open: true, serial: 1, page: 'overview' };
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team', async read() { return ready; } });
  const job = Promise.withResolvers<UsageView>();
  let pending: AbortSignal | undefined;
  const app = new Companion(desktop(page), noThread, quota, undefined, async (_owner, signal) => {
    pending = signal;
    return job.promise;
  });
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  const now = Date.now();
  // Desktop push can leave the value older than the quota TTL. The current
  // observer still identifies the member, but its balance must not be used.
  const cache = { binding: 'team', member: 'test-member', checkedAt: now - 180_000,
    primary: { windowDurationMins: 10080, usedPercent: 32, resetsAt: Math.floor(now / 1000) + 80000 } };
  page.reading.usageCache = cache;
  page.reading.cacheSubscribed = false;
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'identity');
  page.reading.cacheSubscribed = true;
  for (const other of [{ member: 'other' }, { binding: 'other' }]) {
    page.reading.usageCache = { ...cache, ...other };
    await app.tick();
    assert.equal(page.last?.tracker?.usage?.state, 'identity');
  }
  assert.ok(!pending);
  page.reading.usageCache = cache;
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'loading');
  assert.ok(page.last?.tracker?.quota.state === 'ready' && !page.last.tracker.quota.fromCache);
  page.reading.usageCache = { ...cache, member: 'other', checkedAt: now };
  await app.tick();
  assert.equal((pending as AbortSignal | undefined)?.aborted, true);
  job.resolve(dailyUsage(1234));
  await flush(); await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'identity');
  assert.doesNotMatch(JSON.stringify(page.last), /"tokens":1234/);
});

test('workspace usage and local scans require a desktop owner, even if the startup quota was recovered', async t => {
  const page = attachedDraft();
  page.tracker = { open: true, serial: 1, page: 'overview', workspace: true };
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team', async read() { return ready; } });
  let calls = 0, scans = 0;
  const app = new Companion(desktop(page), noThread, quota, undefined, async () => dailyUsage(++calls),
    () => ({ async read() { scans++; return { state: 'unavailable' }; }, close() {} }));
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.tracker?.quota.state, 'ready');
  assert.equal(page.last?.tracker?.usage?.state, 'identity');
  assert.equal(page.last?.tracker?.local?.state, 'identity');
  assert.deepEqual([calls, scans], [0, 0]);
  page.reading.quotaOwner = { binding: 'team', member: 'test-member' };
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'ready');
  assert.equal(page.last?.tracker?.local?.state, 'unavailable');
  assert.deepEqual([calls, scans], [1, 1]);
});

test('two overviews share one read, suppress duplicate payloads and add no quota or radar refresh', async t => {
  const a = attachedDraft(), b = attachedDraft();
  const owner = { binding: 'private-workspace', member: 'test-member' };
  a.reading.quotaOwner = b.reading.quotaOwner = owner;
  const jobs: boolean[] = [];
  const quota = new QuotaService({ stamp: () => 'same', binding: () => owner.binding,
    async read(_signal, _snapshot, detailed) { jobs.push(!!detailed); return ready; } });
  let calls = 0;
  const wait = Promise.withResolvers<UsageView>();
  const app = new Companion(desktop(a, b), noThread, quota, undefined, async actual => {
    assert.deepEqual(actual, owner);
    calls++;
    return wait.promise;
  });
  t.after(() => app.stop());
  await app.tick(); await flush();
  assert.equal(calls, 0);
  for (const page of [a, b]) {
    delete page.reading.quotaOwner;
    page.tracker = { open: true, serial: 2, page: 'overview' };
  }
  await app.tick();
  assert.equal(a.last?.tracker?.usage?.state, 'loading');
  b.tracker.action = 'usage';
  await app.tick();
  assert.equal(calls, 1);
  const result = dailyUsage(4321);
  wait.resolve(result); await flush();
  const report = await app.tick();
  assert.deepEqual(a.last?.tracker?.usage, result);
  assert.deepEqual(b.last?.tracker?.usage, result);
  assert.doesNotMatch(JSON.stringify([a.last, b.last]), /private-workspace|test-member/);
  assert.doesNotMatch(JSON.stringify(report), /4321|startDate|private-workspace|test-member/);
  await app.tick();
  assert.equal(a.last?.tracker?.usage, undefined);
  b.tracker.page = 'radar';
  a.tracker.open = false;
  await app.tick();
  assert.equal(a.last?.tracker, undefined);
  assert.equal(b.last?.tracker?.usage, undefined);
  a.tracker = { open: true, serial: 4, page: 'overview' };
  b.tracker.page = 'overview';
  await app.tick();
  assert.deepEqual((a.last as Presentation).tracker?.usage, result);
  assert.equal(b.last?.tracker?.usage, undefined);
  assert.equal(calls, 1);
  assert.deepEqual(jobs, [false]);
});

const localActivity = (checkedAt: number): LocalView => ({
  state: 'ready', checkedAt, partial: false, priceDate: '2026-12-20', ranges: {},
});

for (const source of ['local', 'usage'] as const) {
  test('manual ' + source + ', public radar, account and update checks only read their own data', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const page = new WindowPage(), other = new WindowPage();
    page.reading.quotaOwner = { binding: 'team', member: 'A' };
    other.reading.quotaOwner = { binding: 'team', member: 'B' };
    const calls: string[] = [];
    const quota: QuotaMonitor = {
      permits: owner => owner?.binding === 'team' && owner.member === 'A',
      personal(trigger) { if (trigger) calls.push(trigger); return personalState('ready'); },
      sample() { calls.push('footer'); return { state: 'loading' }; }, clear() {},
    };
    const radar = new ResetRadar().view();
    const app = new Companion(desktop(page, other), noThread, quota, {
      view: () => radar, tick() {}, stop() {}, refresh() { calls.push('radar'); },
    }, async () => { calls.push('usage'); return dailyUsage(12); }, source === 'local' ? () => ({
      async read() { calls.push('local'); return localActivity(now); }, close() {},
    }) : undefined, undefined, undefined, {
      dispatch: action => calls.push(action),
      view: () => ({ source: 'source', activeVersion: '0.5.0', channel: 'main', density: 'standard',
        local: true, eligible: true, watching: true, phase: 'idle', components: ['desktop'] }),
    });
    t.after(() => app.stop());
    // Warm the cache so opening the overview cannot be mistaken for a manual refresh.
    page.tracker.page = 'overview';
    await app.tick(); await flush(); await app.tick();
    assert.deepEqual(calls.splice(0), [source]);
    for (const [tab, action, expected] of [
      ['overview', source, [source]],
      ['radar', 'refresh', ['radar']],
      ['radar', 'verify', ['manual']],
      ['settings', 'pt:check', ['pt:check']],
      // A stale renderer must not restart the retired combined action.
      ['overview', 'refresh-all' as Tracker['action'], []],
    ] as const) {
      now += 3000;
      page.tracker.page = tab;
      page.tracker.action = action;
      await app.tick(); await flush(); await app.tick();
      assert.deepEqual(calls.splice(0), expected, action);
      assert.equal(!!page.last?.tracker?.settings, tab === 'settings');
      if (action === source) {
        assert.deepEqual(page.last?.tracker?.[source], source === 'local' ? localActivity(now) : dailyUsage(12));
      } else {
        assert.equal(page.last?.tracker?.[source], undefined);
      }
    }

    // Neither a different member nor a pending identity may trigger private reads.
    for (const blocked of [other, page]) {
      now += 3000;
      blocked.reading.checkingOwner = blocked === page;
      blocked.tracker.page = 'overview';
      blocked.tracker.action = source;
      await app.tick();
      assert.equal(blocked.last?.tracker?.quota.state, 'identity');
      assert.notEqual(blocked.last?.tracker?.[source]?.state, 'ready');
      blocked.tracker.page = 'radar';
      blocked.tracker.action = 'verify';
      await app.tick();
      assert.deepEqual(calls, []);
    }
  });
}

for (const startup of ['empty', 'config', 'reconnect']) {
  test('restart restores quota and overview after ' + startup + ' with fresh desktop evidence', async t => {
    const page = attachedDraft(), display = desktop();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let stamp = 'before', reads = 0, scans = 0;
    const owner = { binding: 'team', member: 'test-member' };
    const first = Promise.withResolvers<QuotaRead>();
    const service = new QuotaService({ stamp: () => stamp, binding: () => 'team',
      async read() { return ++reads === 1 && startup !== 'empty' ? first.promise : ready; } });
    const app = new Companion(display, noThread, service, undefined, undefined, actual => {
      assert.deepEqual(actual, owner);
      return { async read() { scans++; return localActivity(123); }, close() {} };
    });
    t.after(() => app.stop());
    if (startup === 'empty') await app.tick();
    display.windows.push(page);
    await app.tick();
    if (startup === 'config') stamp = 'after';
    if (startup === 'reconnect') page.reading.quotaEpoch = 1;
    await app.tick();
    first.resolve(ready);
    await flush();
    assert.equal(service.permits(owner), false);
    now += 10;
    page.reading.cacheSubscribed = true;
    page.reading.usageCache = { ...owner, checkedAt: now,
      primary: { windowDurationMins: 300, usedPercent: 64, resetsAt: Math.floor(now / 1000) + 2000 } };
    await app.tick(); await flush();
    const status = await app.tick();
    const footer = page.last?.quota?.state;
    page.tracker = { open: true, serial: 1, page: 'overview' };
    await app.tick(); await flush(); await app.tick();
    assert.deepEqual({ footer, overview: page.last?.tracker?.local?.state, scans, matched: status.cacheMatched },
      { footer: 'ready', overview: 'ready', scans: 1, matched: 1 });
    assert.equal(reads, startup === 'empty' ? 1 : 2);
  });
}

test('restart checks both local account replies before showing the overview even when credits are offline', async t => {
  for (const changed of [false, true]) {
    const page = attachedDraft(), display = desktop();
    const owner = localOwner('salt', 'team', 'member');
    const now = Date.now();
    page.reading.cacheSubscribed = true;
    page.reading.usageCache = { ...owner, checkedAt: now - 1000,
      primary: { windowDurationMins: 10080, usedPercent: 50, resetsAt: Math.floor(now / 1000) + 2000 } };
    page.tracker = { open: true, serial: 1, page: 'overview' };
    let binding: string | undefined, reads = 0, scans = 0;
    const service = new QuotaService({ stamp: () => 'stable', binding: () => binding,
      async read(_signal, desktop) {
        if (++reads > 1) return { state: 'network' };
        const result = Promise.withResolvers<QuotaRead>();
        const flow = quotaProtocol(process.cwd(), () => {}, (value, key, verified) => {
          binding = key;
          result.resolve({ ...value, verified });
        }, { bindingSalt: 'salt', desktop });
        flow.begin();
        flow.receive({ id: 1, result: { codexHome: process.cwd() } });
        const account = { account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'team' }, userId: 'member' };
        flow.receive({ id: 2, result: account });
        flow.receive({ id: 3, result: changed ? { ...account, userId: 'another' } : account });
        return result.promise;
      } });
    const app = new Companion(display, noThread, service, undefined, undefined, () => ({
      async read() { scans++; return localActivity(123); }, close() {},
    }));
    t.after(() => app.stop());
    await app.tick();
    display.windows.push(page);
    await app.tick();
    assert.notEqual(page.last?.tracker?.quota.state, 'ready');
    assert.equal(scans, 0);
    await flush(); await app.tick(); await flush(); await app.tick();
    assert.equal(page.last?.tracker?.local?.state, changed ? 'identity' : 'ready');
    assert.equal(scans, changed ? 0 : 1);
    assert.equal(service.permits(owner), !changed);
    const quota = page.last?.tracker?.quota;
    if (!changed) {
      assert.ok(quota?.state === 'ready' && quota.fromCache);
      assert.equal(quota.checkedAt, now - 1000);
      assert.equal(quota.windows[0]?.remaining, 50);
    } else assert.equal(quota?.state, 'identity');
    for (let i = 0; i < 5; i++) await app.tick();
    assert.equal(reads, changed ? 1 : 2);
  }
});

test('restart does not spin on an incomplete member even with a live balance', async t => {
  const page = attachedDraft(), display = desktop();
  const now = Date.now();
  page.reading.cacheSubscribed = true;
  page.reading.usageCache = { binding: 'team', member: 'test-member', checkedAt: now,
    primary: { windowDurationMins: 300, usedPercent: 64, resetsAt: Math.floor(now / 1000) + 2000 } };
  let reads = 0;
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team',
    async read() { return ++reads === 1 ? { ...ready, verified: { subject: 'unknown' } } : ready; } });
  const app = new Companion(display, noThread, quota);
  t.after(() => app.stop());
  await app.tick();
  display.windows.push(page);
  for (let i = 0; i < 5; i++) { await app.tick(); await flush(); }
  assert.equal(reads, 1);
  assert.equal(page.last?.quota?.state, 'identity');
  page.reading.refreshQuota = true;
  await app.tick(); await flush();
  delete page.reading.refreshQuota;
  await app.tick();
  assert.equal(reads, 2);
  assert.equal(page.last?.quota?.state, 'ready');
});

test('recovery blocks pre-logout data and cancels checks on lost or conflicting evidence', async t => {
  for (const loss of ['subscription', 'member', 'workspace', 'window', 'logout']) {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const page = attachedDraft(), display = desktop(page);
    const owner = { binding: 'team', member: 'test-member' };
    const job = Promise.withResolvers<QuotaRead>();
    const calls: AbortSignal[] = [];
    const quota = new QuotaService({ stamp: () => 'same', binding: () => 'team',
      read(signal) { calls.push(signal); return job.promise; } });
    const app = new Companion(display, noThread, quota);
    t.after(() => app.stop());
    page.reading.quotaEpoch = 1;
    page.reading.cacheSubscribed = true;
    const data = { ...owner, checkedAt: now - 1,
      primary: { windowDurationMins: 300, usedPercent: 64, resetsAt: Math.floor(now / 1000) + 2000 } };
    page.reading.usageCache = data;
    await app.tick(); await app.tick();
    assert.equal(calls.length, 0);
    page.reading.usageCache = { ...data, checkedAt: ++now };
    await app.tick();
    assert.equal(calls.length, 1);
    if (loss === 'subscription') page.reading.cacheSubscribed = false;
    if (loss === 'member') page.reading.usageCache.member = 'other';
    if (loss === 'workspace') page.reading.usageCache.binding = 'other';
    if (loss === 'window') display.windows.push(attachedDraft());
    if (loss === 'logout') page.reading.quotaEpoch++;
    await app.tick();
    assert.ok(calls[0]?.aborted, loss);
    job.resolve(ready); await flush(); await app.tick();
    assert.equal(quota.permits(owner), false);
    assert.equal(page.last?.quota?.state, 'identity', loss);
    assert.equal(page.last?.personalPreview, undefined);
    t.mock.restoreAll();
  }
});

test('local overviews share a scan and request daily usage only when a window selects workspace', async t => {
  let now = new Date(2026, 11, 20, 12).getTime();
  t.mock.method(Date, 'now', () => now);
  const reset = now / 1000 + 3600;
  const a = attachedDraft(), b = attachedDraft();
  const owner = { binding: 'private-workspace', member: 'test-member' };
  a.reading.quotaOwner = b.reading.quotaOwner = owner;
  let quotas = 0, usageReads = 0;
  const quota = new QuotaService({ stamp: () => 'same', binding: () => owner.binding, async read() {
    quotas++;
    return { ...ready, windows: [{ minutes: 10080, remaining: 54, resetsAt: reset }] };
  } });
  const scans: (number | undefined)[] = [];
  const first = Promise.withResolvers<LocalView>();
  const app = new Companion(desktop(a, b), noThread, quota, undefined, async () => dailyUsage(++usageReads), actual => {
    assert.deepEqual(actual, owner);
    return {
      async read(resetMs) {
        scans.push(resetMs);
        return scans.length === 1 ? first.promise : localActivity(now);
      },
      close() {},
    };
  });
  t.after(() => app.stop());
  await app.tick(); await flush();
  for (const page of [a, b]) delete page.reading.quotaOwner;
  b.tracker.open = true; // radar
  await app.tick();
  assert.deepEqual([quotas, usageReads, scans.length], [1, 0, 0]);
  for (const page of [a, b]) page.tracker = { open: true, serial: 2, page: 'overview' };
  await app.tick();
  for (const page of [a, b]) assert.equal(page.last?.tracker?.local?.state, 'loading');
  assert.deepEqual(scans, [reset * 1000]);
  first.resolve(localActivity(now));
  await flush();
  const status = await app.tick();
  for (const page of [a, b]) assert.deepEqual(page.last?.tracker?.local, localActivity(now));
  assert.doesNotMatch(JSON.stringify(status), /priceDate|checkedAt|private-workspace|test-member/);
  await app.tick();
  for (const page of [a, b]) assert.equal(page.last?.tracker?.local, undefined);
  now += 3000;
  a.tracker.action = b.tracker.action = 'local';
  await app.tick(); await flush(); await app.tick();
  for (const page of [a, b]) assert.deepEqual(page.last?.tracker?.local, localActivity(now));
  assert.deepEqual(scans, [reset * 1000, reset * 1000]);
  assert.deepEqual([quotas, usageReads], [1, 0]);
  a.tracker.workspace = true;
  await app.tick(); await flush(); await app.tick();
  assert.deepEqual(a.last?.tracker?.usage, dailyUsage(1));
  assert.equal(b.last?.tracker?.usage, undefined);
  a.tracker.workspace = false;
  await app.tick();
  b.tracker.workspace = true;
  await app.tick();
  assert.deepEqual(b.last?.tracker?.usage, dailyUsage(1));
  assert.deepEqual([quotas, usageReads, scans.length], [1, 1, 2]);
});

test('switching workspace members closes the old scanner and rejects its late result', async t => {
  const page = attachedDraft();
  page.tracker = { open: true, serial: 1, page: 'overview' };
  let member = 'A';
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'workspace',
    async read() { return { ...ready, verified: { ...ready.verified!, member, subject: member } }; } });
  const jobs: { member?: string; done: (view: LocalView) => void }[] = [];
  const closed: (string | undefined)[] = [];
  const app = new Companion(desktop(page), noThread, quota, undefined, undefined, owner => ({
    read: () => new Promise(done => jobs.push({ member: owner.member, done })),
    close() { closed.push(owner.member); },
  }));
  t.after(() => app.stop());
  for (const next of ['A', 'B']) {
    member = next;
    page.reading.quotaOwner = { binding: 'workspace', member };
    await app.tick(); await flush();
    delete page.reading.quotaOwner;
    assert.equal(page.last?.tracker?.local?.state, 'loading');
  }
  assert.deepEqual(jobs.map(job => job.member), ['A', 'B']);
  assert.deepEqual(closed, ['A']);
  jobs[0]!.done(localActivity(111));
  await flush(); await app.tick();
  assert.equal(page.last?.tracker?.local, undefined);
  jobs[1]!.done(localActivity(222));
  await flush(); await app.tick();
  assert.deepEqual(page.last?.tracker?.local, localActivity(222));
  page.reading.quotaEpoch = 1;
  await app.tick();
  assert.deepEqual(page.last?.tracker?.local, { state: 'identity' });
  assert.deepEqual(closed, ['A', 'B']);
  assert.equal(jobs.length, 2);
});

test('same-member digest suspends presentation without retrying auth or adding a quota request', async t => {
  const page = attachedDraft();
  const owner = { binding: 'workspace', member: 'test-member' };
  page.reading.quotaOwner = owner;
  page.tracker = { open: true, serial: 1, page: 'overview' };
  let reads = 0, calls = 0;
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'workspace',
    async read() { reads++; return ready; } });
  const app = new Companion(desktop(page), noThread, quota, undefined, async () =>
    ++calls === 1 ? { state: 'signed-out' } : dailyUsage(765));
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'signed-out');
  delete page.reading.quotaOwner;
  page.reading.checkingOwner = true;
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'loading');
  assert.notEqual(page.last?.tracker?.quota.state, 'ready');
  page.reading.checkingOwner = false;
  page.reading.quotaOwner = owner;
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'signed-out');
  delete page.reading.quotaOwner;
  page.tracker.open = false;
  await app.tick();
  page.tracker = { open: true, page: 'overview', serial: 3 };
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'signed-out');
  assert.deepEqual([reads, calls], [1, 1]);
  page.tracker.page = 'radar'; // a click followed by an immediate tab switch
  page.tracker.action = 'usage';
  await app.tick(); await flush();
  page.tracker.page = 'overview';
  await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'ready');
  assert.deepEqual([reads, calls], [1, 2]);
  page.reading.checkingOwner = true;
  await app.tick();
  page.reading.checkingOwner = false; // digest ended without owner evidence
  await app.tick();
  assert.equal((page.last as Presentation).tracker?.usage?.state, 'identity');
  assert.notEqual(page.last?.tracker?.quota.state, 'ready');
});

test('switching team members discards late daily usage and withdrawing evidence cancels the new read', async t => {
  const page = attachedDraft();
  page.tracker = { open: true, serial: 1, page: 'overview' };
  let member = 'A';
  const jobs: { member?: string; signal: AbortSignal; done: (result: UsageView) => void }[] = [];
  const quota = new QuotaService({ stamp: () => 'same', binding: () => 'workspace',
    async read() { return { ...ready, verified: { ...ready.verified!, member, subject: member } }; } });
  const app = new Companion(desktop(page), noThread, quota, undefined,
    (owner, signal) => new Promise(done => jobs.push({ member: owner.member, signal, done })));
  t.after(() => app.stop());
  for (const next of ['A', 'B']) {
    member = next;
    page.reading.quotaOwner = { binding: 'workspace', member };
    await app.tick(); await flush();
    delete page.reading.quotaOwner;
  }
  assert.deepEqual(jobs.map(j => j.member), ['A', 'B']);
  assert.ok(jobs[0]!.signal.aborted);
  jobs[0]!.done(dailyUsage(911));
  await flush(); await app.tick();
  assert.doesNotMatch(JSON.stringify(page.last), /"tokens":911/);
  page.reading.quotaEpoch = 1;
  await app.tick();
  assert.ok(jobs[1]!.signal.aborted);
  jobs[1]!.done(dailyUsage(912));
  await flush(); await app.tick();
  assert.equal(page.last?.tracker?.usage?.state, 'identity');
  assert.equal(jobs.length, 2);
});

test('late hot-attach reads cannot escape after logout, a pending digest, another window or document loss', async t => {
  for (const change of ['logout', 'checking', 'another', 'lost', 'file', 'workspace']) {
    const page = attachedDraft(), display = desktop(page);
    let stamp = 'same', pending: AbortSignal | undefined;
    const job = Promise.withResolvers<QuotaRead>();
    const quota = new QuotaService({ stamp: () => stamp, binding: () => 'team',
      read(signal) { pending = signal; return job.promise; } });
    const app = new Companion(display, noThread, quota);
    t.after(() => app.stop());
    await app.tick();
    assert.equal(pending?.aborted, false, change);
    assert.equal(page.last?.quota?.state, 'loading');
    assert.equal(page.last?.personalPreview, undefined);
    if (change === 'logout') page.reading.quotaEpoch = 1;
    if (change === 'checking') page.reading.checkingOwner = true;
    if (change === 'another') display.windows.push(attachedDraft());
    if (change === 'lost') display.windows.pop();
    if (change === 'file') stamp = 'changed';
    if (change === 'workspace') page.reading.quotaSnapshot = { binding: 'other' };
    await app.tick();
    if (change !== 'workspace') assert.equal(pending?.aborted, true, change);
    job.resolve(ready); await flush();
    page.reading.checkingOwner = false;
    await app.tick(); await app.tick();
    for (const current of display.windows) {
      assert.equal(current.last?.personalPreview, undefined, change);
      assert.notEqual(current.last?.quota?.state, 'ready', change);
    }
    assert.equal(quota.personal().checkedAt, null, change);
  }
});

test('hot attach needs a complete member and workspace and can verify cards without rolling quota', async t => {
  for (const variant of ['member', 'workspace', 'no-limits', 'complete']) {
    const page = attachedDraft();
    page.tracker.open = true;
    const quota = new QuotaService({
      stamp: () => 'stable', binding: () => variant === 'workspace' ? undefined : 'team',
      async read() {
        const account = { ...ready.verified!, member: variant === 'member' ? undefined : 'test-member' };
        return variant === 'no-limits' ? { state: 'no-limits', verified: account } : { ...ready, verified: account };
      },
    });
    const app = new Companion(desktop(page), noThread, quota);
    t.after(() => app.stop());
    await app.tick(); await flush(); await app.tick();
    const success = variant === 'complete' || variant === 'no-limits';
    assert.equal(page.last?.tracker?.personal?.availableCount, success ? 1 : null, variant);
    assert.equal(page.last?.tracker?.quota.state, success ? variant === 'complete' ? 'ready' : 'no-limits' : 'identity');
    assert.doesNotMatch(JSON.stringify(page.last), /private-user|test-member|team/);
  }
});

test('a recovered page is pinned to the original member and cannot inherit another window’s reads', async t => {
  const page = attachedDraft(), display = desktop(page);
  let member = 'A';
  const quota = new QuotaService({ stamp: () => 'stable', binding: () => 'team',
    async read() { return { ...ready, verified: { ...ready.verified!, member, subject: member } }; } });
  const app = new Companion(display, noThread, quota);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.personalPreview?.availableCount, 1);
  const other = attachedDraft();
  member = 'B';
  other.reading.quotaOwner = { binding: 'team', member };
  display.windows.push(other);
  await app.tick(); await flush();
  delete other.reading.quotaOwner;
  page.tracker.open = true;
  page.tracker.action = 'verify';
  await app.tick();
  assert.equal(page.last?.personalPreview, undefined);
  assert.equal(page.last?.tracker?.personal?.availableCount, null);
  assert.equal(page.last?.tracker?.quota.state, 'identity');
  assert.equal(other.last?.personalPreview?.availableCount, 1);
  display.windows.pop();
  await app.tick(); await app.tick();
  assert.equal(page.last?.personalPreview, undefined);
  assert.equal(page.last?.tracker?.quota.state, 'identity');
});

test('a workspace-only conflict revokes a recovered page even without a second member signal', async t => {
  const page = attachedDraft();
  let calls = 0;
  const quota = new QuotaService({ stamp: () => 'stable', binding: () => 'team',
    async read() { calls++; return ready; } });
  const app = new Companion(desktop(page), noThread, quota);
  t.after(() => app.stop());
  await app.tick(); await flush(); await app.tick();
  assert.equal(page.last?.personalPreview?.availableCount, 1);
  page.reading.quotaSnapshot = { binding: 'different' };
  await app.tick();
  delete page.reading.quotaSnapshot;
  await app.tick();
  assert.equal(page.last?.personalPreview, undefined);
  assert.equal(page.last?.quota?.state, 'identity');
  assert.equal(calls, 1);
});
