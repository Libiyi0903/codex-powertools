import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { watchDesktopQuota } from '../../src/frontend/quota/desktop-quota-observer.ts';
import type { QuotaView } from '../../src/contracts/quota.ts';
import { installBridge } from '../../src/frontend/shell/desktop-renderer.ts';
import type { RenderResult, Presentation, Reading } from '../../src/contracts/desktop-bridge.ts';
import { threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const origin = 'app://local';
const primary = { windowDurationMins: 300, usedPercent: 100, resetsAt: null };
const secondary = { windowDurationMins: 10080, usedPercent: 40, resetsAt: null };
const response = (result: object) => ({ type: 'mcp-response', message: { result } });
const limits = { accountId: 'private-id', rateLimits: { limitId: 'codex', primary, secondary } };
const switched = { type: 'mcp-notification', method: 'account/updated' };

function usageButton(description: string, label = '用量') {
  return {
    label, description, hidden: false, inMessage: false, indicator: true, isConnected: true,
    getAttribute(name: string) { return name === 'aria-label' ? this.label : name === 'aria-description' ? this.description : null; },
    querySelector(selector: string) { return this.indicator && selector.includes('data-transition-phase') ? {} : null; },
    closest(selector: string) { return this.inMessage && selector.includes('contenteditable') ? {} : null; },
    getBoundingClientRect() { return { width: this.hidden ? 0 : 30, height: 30, left: 5, top: 5, right: 35, bottom: 35 }; },
  };
}

function nativeQuota(...buttons: ReturnType<typeof usageButton>[]) {
  const window = {};
  let wakeups = 0, receive: (e: unknown) => void;
  const watched = new Map<object, () => void>();
  const context = {
    window, location: { origin }, innerWidth: 400, innerHeight: 600, notify() { wakeups++; },
    addEventListener(_name: string, listener: typeof receive) { receive = listener; }, removeEventListener() {},
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: { querySelectorAll: () => buttons.filter(button => button.isConnected) },
    MutationObserver: class {
      callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe(node: object) { watched.set(node, this.callback); }
      disconnect() { watched.clear(); }
    },
  };
  const monitor: ReturnType<typeof watchDesktopQuota> =
    runInNewContext('(' + watchDesktopQuota.toString() + ')("salt",()=>{},notify)', context);
  return {
    monitor, buttons, watched, wakes: () => wakeups,
    switchAccount() { receive({ source: window, origin, data: { ...switched, hostId: 'local' } }); },
  };
}

const verified = (checkedAt = Date.now()) => ({
  state: 'ready' as const, checkedAt, windows: [{ minutes: 10080, remaining: 63.25, resetsAt: Math.floor(Date.now() / 1000) + 3600 }],
});
function percentages(view: QuotaView) {
  assert.equal(view.state, 'ready');
  return Array.from(view.windows, w => w.remaining);
}

test('native percentages require a verified match and stay local and monotone during refresh', () => {
  const button = usageButton('每周用量：剩余 63%');
  const { monitor, watched, wakes } = nativeQuota(button);
  const baseline = verified();
  const busy = { ...baseline, refreshing: true };
  assert.equal(monitor.project(busy), busy);
  assert.equal(monitor.mirrored, false);
  assert.deepEqual(percentages(monitor.project(baseline)), [63.25]);
  assert.equal(monitor.mirrored, true);
  button.description = '每周用量：剩余 61%';
  watched.get(button)!();
  assert.equal(wakes(), 1);
  const next = monitor.project(baseline);
  assert.equal(next.state, 'ready');
  assert.equal(next.mirrored, true);
  assert.equal(next.checkedAt, baseline.checkedAt);
  assert.equal(next.windows[0]?.resetsAt, baseline.windows[0]?.resetsAt);
  assert.deepEqual(percentages(next), [61]);
  assert.equal(next.windows[0]?.rounded, true);
  assert.equal(baseline.windows[0] && 'rounded' in baseline.windows[0], false);
  assert.deepEqual(percentages(baseline), [63.25]);
  assert.deepEqual(percentages(monitor.project(busy)), [61]);
  button.description = '每周用量：剩余 62%';
  assert.deepEqual(percentages(monitor.project(baseline)), [61]);
  assert.equal(monitor.mirrored, false);
  monitor.dispose();
  assert.equal(watched.size, 0);
});

test('refresh holds the last visible reading even if the native ring changes or disappears', () => {
  const button = usageButton('每周用量：剩余 63%');
  const { monitor } = nativeQuota(button);
  const baseline = verified();
  monitor.project(baseline);
  button.description = '每周用量：剩余 61%';
  assert.deepEqual(percentages(monitor.project(baseline)), [61]);
  const busy = { ...baseline, refreshing: true };
  button.hidden = true;
  assert.deepEqual(percentages(monitor.project(busy)), [61]);
  button.hidden = false;
  button.description = '每周用量：剩余 58%';
  assert.deepEqual(percentages(monitor.project(busy)), [61]);
  assert.deepEqual(percentages(monitor.project(verified(baseline.checkedAt + 1))), [63.25]);
  monitor.dispose();
});

test('collapsing the sidebar keeps the last visible balance but cannot sample hidden values or stop verification', () => {
  const button = usageButton('每周用量：剩余 63%');
  const { monitor } = nativeQuota(button);
  const baseline = verified();
  monitor.project(baseline);
  button.description = '每周用量：剩余 50%';
  assert.deepEqual(percentages(monitor.project(baseline)), [50]);
  button.hidden = true;
  button.description = '每周用量：剩余 40%';
  assert.deepEqual(percentages(monitor.project(baseline)), [50]);
  assert.equal(monitor.mirrored, false);
  button.hidden = false;
  assert.deepEqual(percentages(monitor.project(baseline)), [40]);
  assert.equal(monitor.mirrored, true);
  button.hidden = true;
  assert.deepEqual(percentages(monitor.project(verified(baseline.checkedAt + 1))), [63.25]);
  assert.equal(monitor.mirrored, false);
  monitor.dispose();
});

test('a temporarily hidden old account button cannot recalibrate to a different account with the same percentage', () => {
  const button = usageButton('每周用量：剩余 63%');
  const { monitor, switchAccount } = nativeQuota(button);
  const baseline = verified();
  monitor.project(baseline);
  button.hidden = true;
  monitor.project(baseline);
  switchAccount();
  const next = verified(baseline.checkedAt + 1);
  button.hidden = false;
  monitor.project(next);
  button.description = '每周用量：剩余 20%';
  assert.deepEqual(percentages(monitor.project(next)), [63.25]);
  assert.equal(monitor.mirrored, false);
  monitor.dispose();
});

test('a worker-only login change retires the old ring and rejects out-of-order presentations', () => {
  const button = usageButton('每周用量：剩余 63%');
  const { monitor } = nativeQuota(button);
  const first = verified();
  monitor.project(first);
  assert.equal(monitor.mirrored, true);
  assert.equal(monitor.acceptGeneration(2), true);
  assert.equal(monitor.acceptGeneration(1), false);
  monitor.project(verified(first.checkedAt + 1));
  assert.equal(monitor.mirrored, false);
  monitor.dispose();
});

test('dual native windows match both durations, preserve unchanged precision, and cannot outlive a cycle', () => {
  for (const [label, start, next] of [
    ['Usage', '5-hour usage: 90% left. Weekly usage: 63% left', '5-hour usage: 88% left. Weekly usage: 63% left'],
    ['用量', '5 小时用量：剩余 90%。每周用量：剩余 63%。', '5 小时用量：剩余 88%。每周用量：剩余 63%。'],
  ] as const) {
    const button = usageButton(start, label);
    const { monitor } = nativeQuota(button);
    const view = verified();
    monitor.project(view);
    assert.equal(monitor.mirrored, false);
    view.checkedAt++;
    view.windows.unshift({ minutes: 300, remaining: 89.6, resetsAt: view.windows[0]!.resetsAt });
    monitor.project(view);
    assert.equal(monitor.mirrored, true);
    button.description = next;
    assert.deepEqual(percentages(monitor.project(view)), [88, 63.25]);
    const expired = { ...view, windows: view.windows.map(w => ({ ...w, resetsAt: 1 })) };
    assert.equal(monitor.project(expired), expired);
    assert.equal(monitor.mirrored, false);
    monitor.dispose();
  }
});

test('only a unique visible native indicator can calibrate, never credits, reserve or message content', () => {
  const button = usageButton('Weekly usage: 63% left', 'Usage');
  const { monitor, buttons } = nativeQuota(button);
  const view = verified();
  for (const description of ['Weekly usage: 64% left', 'Weekly usage: 163% left', 'Luna Reserve: 63% left',
    'Credits: 63', '每周用量：剩余 63%', 'Weekly usage: 63% left (estimate)']) {
    button.description = description;
    assert.equal(monitor.project(verified(++view.checkedAt)).state, 'ready');
    assert.equal(monitor.mirrored, false);
  }
  button.description = 'Weekly usage: 63% left';
  for (const key of ['hidden', 'inMessage', 'indicator'] as const) {
    button[key] = !button[key];
    monitor.project(verified(++view.checkedAt));
    assert.equal(monitor.mirrored, false);
    button[key] = !button[key];
  }
  buttons.push(usageButton('每周用量：剩余 63%'));
  monitor.project(verified(++view.checkedAt));
  assert.equal(monitor.mirrored, false);
  buttons[1]!.hidden = true;
  monitor.project(verified(++view.checkedAt));
  assert.equal(monitor.mirrored, true);
  monitor.dispose();
});

test('node replacement, a failed lookup or an account change revoke the previous projection', () => {
  for (const cause of ['node', 'identity', 'network'] as const) {
    const button = usageButton('每周用量：剩余 63%');
    const { monitor, buttons, switchAccount } = nativeQuota(button);
    const baseline = verified();
    monitor.project(baseline);
    button.description = '每周用量：剩余 61%';
    assert.deepEqual(percentages(monitor.project(baseline)), [61]);
    if (cause === 'identity') switchAccount();
    if (cause === 'network') assert.equal(monitor.project({ state: 'network' }).state, 'network');
    if (cause === 'node') {
      button.isConnected = false;
      buttons.push(usageButton('每周用量：剩余 60%'));
    }
    assert.equal(monitor.project(baseline), baseline);
    assert.equal(monitor.mirrored, false);
    button.isConnected = false;
    buttons.splice(0, buttons.length, usageButton('每周用量：剩余 63%'));
    monitor.project(verified(baseline.checkedAt + 1));
    assert.equal(monitor.mirrored, true);
    monitor.dispose();
  }
});

// Run the actual serialized functions in an isolated realm with a fake
// composer. No browser, account, clipboard or session files are involved.
function fixture(crypto: unknown = webcrypto, salt = 'salt') {
  const noop = () => {};
  const Observer = class { observe() {} disconnect() {} };
  const listeners = new Map<string, (event: unknown) => void>();
  const window = { setTimeout: noop, clearTimeout: noop };
  const rect = () => ({ width: 1, height: 1, left: 0, top: 0, right: 1, bottom: 1 });
  const editor = { getBoundingClientRect: rect, closest: (_selector: string): object | null => null };
  const editors = [editor];
  let placement = 'thread';
  let dot = false;
  const owner = {
    matches: (s: string) => s === '[data-codex-composer-root]' || (dot && s === '[data-dot-composer]'),
    closest: (_selector: string): object | null => null,
    getAttribute: (s: string) => s === 'data-composer-placement' ? placement : null,
    children: [{ matches: () => true, getAttribute: (): string => threadA }],
    querySelectorAll: (s: string) => s.includes('contenteditable') ? editors : [],
    querySelector: () => null, getBoundingClientRect: rect,
    appendChild(node: { parentElement: object }) { node.parentElement = this; },
  };
  const roots = [owner];
  const buttons: ReturnType<typeof usageButton>[] = [];
  const updates: unknown[][] = [];
  const context = {
    window, location: { origin }, crypto, TextEncoder, salt, noop, innerWidth: 400, innerHeight: 600,
    document: {
      querySelectorAll: (s: string) => s.includes('sidebar') ? roots : s.includes('aria-description') ? buttons : [],
      createElement: () => ({ parentElement: owner, dataset: {}, style: {}, getBoundingClientRect: rect, remove: noop }),
    },
    mount: () => ({ update: (...args: unknown[]) => updates.push(args), locate: noop, dispose: noop, clickable: () => true }),
    addEventListener: listeners.set.bind(listeners), removeEventListener: listeners.delete.bind(listeners),
    getComputedStyle: () => ({ visibility: 'visible' }), cancelAnimationFrame: noop,
    MutationObserver: Observer, ResizeObserver: Observer,
  };
  const bridge = runInNewContext('(' + installBridge.toString() + ')(8000,mount,noop,"",noop,noop,noop,"",noop,' +
    watchDesktopQuota.toString() + ',salt); globalThis.__codexPowertoolsBridge', context) as {
    sample(): Reading; waitForChange(): Promise<boolean>; present(next: Presentation): RenderResult; dispose(): void;
  };
  return {
    bridge, updates, buttons,
    addEditor(inQuestion: boolean) {
      editors.unshift({ ...editor, closest: selector => inQuestion && selector.includes('[data-composer-request-card]') ? {} : null });
    },
    addRoot(left: number, top: number) {
      roots.push({ ...owner, getBoundingClientRect: () => ({ ...rect(), left, top, right: left + 1, bottom: top + 1 }) });
    },
    addSide(id: string) {
      const root = { ...owner, closest: (s: string) => s.includes('right-panel') ? {} : null,
        children: [{ matches: () => true, getAttribute: () => id }] };
      roots.unshift(root);
      return { change(value: string) { id = value; }, remove() { roots.splice(roots.indexOf(root), 1); } };
    },
    place(value: string) { placement = value; },
    setDot(value: boolean) { dot = value; },
    emit(data: object, extra = {}) {
      listeners.get('message')?.({ source: window, origin, data: { hostId: 'local', ...data }, ...extra });
    },
    sample: () => JSON.parse(JSON.stringify(bridge.sample())) as Reading,
  };
}

test('the footer follows the visible native percentage even when the independent lookup cannot bind', () => {
  const { sample, bridge, buttons, updates, emit } = fixture();
  const button = usageButton('每周用量：剩余 84%');
  buttons.push(button);
  const draw = (quota: QuotaView) => {
    const { revision, quotaEpoch, ownerRevision } = sample();
    bridge.present({ revision, quotaEpoch, ownerRevision, threadId: threadA, label: 'test', canMirror: false, quota });
    return updates.at(-1)?.[1] as QuotaView;
  };
  const failed = { state: 'identity' } as const;
  const first = draw(failed);
  assert.equal(first.state, 'ready');
  assert.equal(first.nativeOnly, true);
  assert.deepEqual(percentages(first), [84]);
  assert.equal(first.windows[0]?.resetsAt, null);
  assert.equal(first.windows[0]?.rounded, true);
  assert.doesNotMatch(JSON.stringify(sample()), /84|remaining/);
  button.description = '每周用量：剩余 83%';
  assert.deepEqual(percentages(draw({ state: 'loading' })), [83]);
  button.hidden = true;
  assert.equal(draw(failed).state, 'identity');
  button.hidden = false;
  button.description = '5 小时用量：剩余 0%。每周用量：剩余 82%。';
  assert.deepEqual(percentages(draw(failed)), [0, 82]);
  buttons.push(usageButton('每周用量：剩余 12%'));
  assert.equal(draw(failed).state, 'identity');
  buttons.pop();
  button.inMessage = true;
  assert.equal(draw(failed).state, 'identity');
  button.inMessage = false;
  emit(switched);
  assert.equal(draw(failed).state, 'identity');
  assert.equal(draw({ state: 'loading' }).state, 'loading');
  bridge.dispose();
});

test('healthy app server snapshots preserve the owner, real disconnects and reconnects invalidate it', () => {
  const { sample, bridge, emit } = fixture();
  const connection = { type: 'codex-app-server-connection-changed', state: 'connected', isSnapshot: true };
  emit(connection);
  emit({ type: 'codex-app-server-initialized', isSnapshot: true });
  assert.equal(sample().quotaEpoch, 0);
  emit({ ...connection, state: 'disconnected' });
  emit({ ...connection, isSnapshot: false });
  emit({ type: 'codex-app-server-initialized' });
  assert.equal(sample().quotaEpoch, 3);
  bridge.dispose();
});

test('a request card editor is separate from the chat composer, two chat editors remain ambiguous', () => {
  const { sample, bridge, addEditor } = fixture();
  const before = sample();
  assert.equal(before.threadId, threadA);
  addEditor(true);
  assert.deepEqual(sample(), before);
  addEditor(false);
  assert.equal(sample().state, 'ambiguous-composer');
  bridge.dispose();
});

test('offscreen roots do not change the current binding, two roots outside a split remain ambiguous', () => {
  const { sample, bridge, addRoot } = fixture();
  const before = sample();
  assert.equal(before.state, 'identified');
  addRoot(-1, 5);
  addRoot(5, 600);
  assert.deepEqual(sample(), before);
  addRoot(5, 5);
  assert.equal(sample().state, 'ambiguous-composer');
  bridge.dispose();
});

test('the side pane requires its own ID and rejects stale frames after close and reopen', () => {
  const { sample, bridge, addSide } = fixture();
  const main = sample();
  const side = addSide(threadA);
  assert.equal(sample().panes?.[0]?.state, 'ambiguous-thread');
  side.change(threadB);
  const right = sample().panes![0]!;
  assert.equal(right.threadId, threadB);
  assert.notEqual(right.revision, main.revision);
  const frame = { threadId: threadB, revision: right.revision, label: 'side' };
  assert.equal(bridge.present(frame).accepted, true);
  assert.equal(bridge.present({ ...frame, threadId: threadA }).accepted, false);
  side.remove();
  assert.deepEqual(sample(), main);
  addSide(threadB);
  assert.notEqual(sample().panes![0]!.revision, right.revision);
  assert.equal(bridge.present(frame).accepted, false);
  assert.equal(sample().revision, main.revision);
  bridge.dispose();
});

test('a Dot composer never inherits a retained local portal or accepts a late draft frame', () => {
  const { bridge, sample, place, setDot } = fixture(null);
  const local = sample();
  place('home');
  const draft = sample();
  setDot(true);
  place('thread');
  const dot = sample();
  assert.equal(dot.state, 'dot-composer');
  assert.equal(dot.threadId, null);
  assert.equal(dot.pending, undefined);
  assert.equal(bridge.present({ revision: local.revision, threadId: threadA, label: 'stale' }).accepted, false);
  assert.equal(bridge.present({ revision: draft.revision, threadId: null, label: null, quota: { state: 'loading' } }).accepted, false);
  setDot(false);
  const restored = sample();
  assert.equal(restored.threadId, threadA);
  assert.notEqual(restored.revision, local.revision);
  bridge.dispose();
});

test('draft quota rejects stale account and navigation results even when the old portal is still present', () => {
  const { bridge, emit, updates, sample, place } = fixture(null);
  const previous = sample();
  place('home');
  const draft = sample();
  assert.equal(draft.state, 'no-thread');
  assert.equal(draft.threadId, null);
  const frame: Presentation = { revision: draft.revision, threadId: null, label: null,
    quotaEpoch: draft.quotaEpoch, quota: { state: 'ready', checkedAt: 1, windows: [{ minutes: 300, remaining: 4, resetsAt: null }] } };
  assert.equal(bridge.present({ ...frame, revision: previous.revision, threadId: threadA, label: 'old' }).accepted, false);
  assert.equal(bridge.present(frame).accepted, true);
  assert.deepEqual(updates.at(-1), [undefined, frame.quota]);
  emit(switched);
  bridge.present(frame);
  assert.equal(JSON.stringify(updates.at(-1)), '[null,{"state":"loading"}]');
  place('thread');
  assert.equal(bridge.present(frame).accepted, false);
  place('home');
  assert.equal(bridge.present(frame).accepted, false);
  bridge.dispose();
});

test('local auth changes clear only quota immediately and reject a late presentation for the same thread', async () => {
  const { bridge, emit, updates, sample } = fixture(null);
  emit(switched, { source: {} });
  emit(switched, { origin: 'https://example.invalid' });
  emit({ ...switched, hostId: 'remote' });
  emit(response(limits));
  const first = sample();
  assert.equal(first.quotaEpoch, 0);
  assert.equal(first.quotaSnapshot, undefined);
  const frame: Presentation = { revision: first.revision, threadId: threadA, label: 'test', metrics: 'loading',
    quotaEpoch: 0, quota: { state: 'ready', checkedAt: 1, windows: [{ minutes: 300, remaining: 4, resetsAt: null }] } };
  bridge.present(frame);
  assert.equal(updates.at(-1)?.[1], frame.quota);
  const changed = bridge.waitForChange();
  emit(switched);
  assert.equal(await changed, true);
  assert.equal(JSON.stringify(updates.at(-1)), '["loading",{"state":"loading"}]');
  bridge.present({ ...frame, metrics: 'unavailable' });
  assert.equal(JSON.stringify(updates.at(-1)), '["unavailable",{"state":"loading"}]');
  assert.equal(sample().revision, first.revision);
  bridge.present({ ...frame, quotaEpoch: 1 });
  assert.equal(updates.at(-1)?.[1], frame.quota);
  emit({ type: 'mcp-notification', method: 'account/login/completed' });
  for (const type of ['codex-app-server-connection-changed', 'codex-app-server-initialized',
    'codex-app-server-fatal-error', 'chatgpt-auth-token-unavailable']) emit({ type });
  assert.equal(sample().quotaEpoch, 6);
  bridge.dispose();
});

test('only numeric Codex windows and a one-shot salted binding leave the renderer', async () => {
  const { bridge, sample, emit } = fixture();
  const codex = { primary: { ...primary, extra: 'private' }, secondary, planType: 'plus' };
  emit({ ...response({ ...limits, rateLimitsByLimitId: { codex, other: {} } }), requestMethod: 'account/rateLimits/read' });
  assert.equal(await bridge.waitForChange(), true);
  assert.deepEqual(sample().quotaSnapshot, {
    binding: createHash('sha256').update('salt:private-id').digest('hex'), primary, secondary,
  });
  assert.equal(sample().quotaSnapshot, undefined);
  bridge.dispose();
});

test('local account replies identify a workspace and detect same-workspace user changes and logout', { timeout: 2000 }, async () => {
  const { bridge, sample, emit } = fixture();
  const account = (userId: string) => response({ account: { type: 'chatgpt', email: 'private@example.invalid' },
    requiresOpenaiAuth: true, userId, workspaceRouting: { chatgptAccountId: 'private-id' } });
  emit(account('user-one'));
  await bridge.waitForChange();
  const a = sample();
  const binding = createHash('sha256').update('salt:private-id').digest('hex');
  const member = createHash('sha256').update('salt:' + JSON.stringify(['member', 'user-one'])).digest('hex');
  assert.deepEqual(a.quotaOwner, { binding, member });
  assert.equal(a.quotaEpoch, 0);
  assert.doesNotMatch(JSON.stringify(a), /private|example|user-one/);
  assert.equal(sample().quotaOwner, undefined);
  emit(response(limits));
  await bridge.waitForChange();
  const paired = sample().quotaSnapshot;
  assert.equal(paired?.member, member);
  assert.equal(paired?.binding, binding);
  assert.doesNotMatch(JSON.stringify(paired), /private|example|user-one/);
  emit(account('user-two'));
  await bridge.waitForChange();
  const next = sample();
  assert.equal(next.quotaEpoch, 1);
  assert.equal(next.quotaOwner?.binding, binding);
  assert.notEqual(next.quotaOwner?.member, member);
  emit(response({ account: null, requiresOpenaiAuth: true }));
  assert.equal(sample().quotaEpoch, 2);
  bridge.dispose();
});

test('untrusted, unrelated, sparse and malformed data never start a digest', () => {
  let calls = 0;
  const crypto = { subtle: { digest: () => { calls++; } } };
  const { bridge, emit } = fixture(crypto);
  emit({ ...response(limits), hostId: 'other' });
  emit({ ...response(limits), requestMethod: 'account/read' });
  emit({ type: 'mcp-notification', method: 'account/rateLimits/updated', params: limits });
  emit(response({ rateLimits: limits.rateLimits }));
  emit(response({ ...limits, rateLimitsByLimitId: { other: limits.rateLimits } }));
  emit(response({ ...limits, rateLimits: { limitId: 'other', primary } }));
  emit(response({ ...limits, rateLimits: { limitId: 'codex', primary: { ...primary, usedPercent: '1' } } }));
  const disabled = fixture(crypto, '');
  disabled.emit(response(limits));
  assert.equal(calls, 0);
  disabled.bridge.dispose();
  bridge.dispose();
});

test('a same-workspace A/B/A switch cannot be lost when account and quota digests complete out of order', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<ArrayBuffer>>[] = [];
  const { bridge, sample, emit } = fixture({ subtle: { digest() {
    const job = Promise.withResolvers<ArrayBuffer>();
    jobs.push(job);
    return job.promise;
  } } });
  const login = (userId: string) => emit(response({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true,
    userId, workspaceRouting: { chatgptAccountId: 'private-id' } }));
  const finish = async (i: number, value: number) => { jobs[i]!.resolve(new Uint8Array(32).fill(value).buffer); await flush(); };
  login('A');
  await finish(0, 9); await finish(1, 1);
  assert.equal(sample().quotaEpoch, 0);
  login('B');
  emit(response(limits));
  await finish(4, 9);
  assert.equal(sample().quotaSnapshot, undefined);
  login('A');
  await finish(5, 9); await finish(6, 1);
  await finish(2, 9); await finish(3, 2);
  const back = sample();
  assert.ok(back.quotaEpoch);
  assert.deepEqual(back.quotaOwner, { binding: '09'.repeat(32), member: '01'.repeat(32) });
  assert.equal(back.quotaSnapshot, undefined);
  bridge.dispose();
});

test('later quota, identity change or disposal supersedes pending digests', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<ArrayBuffer>>[] = [];
  const { sample, bridge, emit } = fixture({ subtle: { digest() {
    const job = Promise.withResolvers<ArrayBuffer>();
    jobs.push(job);
    return job.promise;
  } } });
  const finish = async (i: number) => { jobs[i]!.resolve(new Uint8Array(32).fill(i).buffer); await flush(); };
  emit(response(limits));
  emit(response(limits));
  await finish(1);
  await finish(0);
  assert.equal(sample().quotaSnapshot?.binding, '01'.repeat(32));
  emit(response(limits));
  emit(switched);
  await finish(2);
  assert.equal(sample().quotaSnapshot, undefined);
  emit(response(limits));
  await finish(3);
  emit(switched);
  assert.equal(sample().quotaSnapshot, undefined);
  emit(response(limits));
  bridge.dispose();
  await finish(4);
  emit(response(limits));
  assert.equal(jobs.length, 5);
  assert.equal(sample().quotaSnapshot, undefined);
});

test('a pending account digest clears the footer synchronously and fences late replies even at epoch zero', async () => {
  const job = Promise.withResolvers<ArrayBuffer>();
  const { bridge, updates, emit, sample } = fixture({ subtle: { digest: () => job.promise } });
  const first = sample();
  const frame: Presentation = { revision: first.revision, threadId: threadA, label: 'test', quotaEpoch: 0,
    ownerRevision: first.ownerRevision, quotaGeneration: 0, quota: verified() };
  bridge.present(frame);
  assert.equal(updates.at(-1)?.[1], frame.quota);
  emit(response({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: 'B',
    workspaceRouting: { chatgptAccountId: 'team' } }));
  assert.equal(sample().checkingOwner, true);
  assert.equal(JSON.stringify(updates.at(-1)?.[1]), '{"state":"loading"}');
  bridge.present(frame);
  assert.equal(JSON.stringify(updates.at(-1)?.[1]), '{"state":"loading"}');
  job.resolve(new Uint8Array(32).fill(1).buffer); await flush();
  const next = sample();
  assert.equal(next.quotaEpoch, 0);
  assert.ok(next.quotaOwner);
  assert.notEqual(next.ownerRevision, first.ownerRevision);
  bridge.present(frame);
  assert.equal(JSON.stringify(updates.at(-1)?.[1]), '{"state":"loading"}');
  bridge.present({ ...frame, ownerRevision: next.ownerRevision });
  assert.equal(updates.at(-1)?.[1], frame.quota);
  bridge.dispose();
});
