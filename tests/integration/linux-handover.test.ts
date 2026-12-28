import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { linuxSession } from '../../scripts/launchers/linux-session.ts';
import type { LinuxUpdates } from '../../scripts/launchers/linux-updates.ts';
import type { Detail } from '../../scripts/launchers/linux-diagnostics.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';

const url = 'app://-/index.html?restoreLastRoute=1';
const target = 'private-window';
const fallback = { entry: new URL('file:///private/old.ts'), hash: 'old' };
const offer = { entry: new URL('file:///private/new.ts'), hash: 'next' };
type Case = 'success' | 'busy' | 'unknown' | 'input' | 'navigation' | 'window' | 'withdrawn' |
  'broken' | 'invisible' | 'interrupted' | 'same' | 'recover' | 'receipt' | 'offline';

// Keep the production supervisor and the activity channel. Substitute only
// the two runtimes, the local release inbox and the native CDP responses.
async function exercise(mode: Case) {
  const abort = new AbortController();
  let sample = 0, prepared = 0, paused = 0, closed = 0, attempts = 0, oldTicks = 0, nextTicks = 0;
  let accepted = 0, rejected = 0, monitors = 0, monitorCloses = 0;
  const calls: string[] = [], states: string[] = [];
  const details: Detail[] = [];
  const guards = new Set<DesktopPipe>();
  const pipe: DesktopPipe = {
    signal: abort.signal, close: () => abort.abort(),
    async rpc<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push(method);
      switch (method) {
        case 'Browser.getVersion': return { protocolVersion: '1.3' } as T;
        case 'SystemInfo.getProcessInfo': return { processInfo: [{ type: 'browser', id: 71 }] } as T;
        case 'Target.getTargets': return { targetInfos: [{ targetId: mode === 'window' ? 'other' : target, type: 'page', url }] } as T;
        case 'Target.attachToTarget': return { sessionId: 'private-session' } as T;
        case 'Target.detachFromTarget': return {} as T;
        case 'Page.getFrameTree': {
          const loaderId = mode === 'navigation' && prepared ? 'replaced' : 'original';
          return { frameTree: { frame: { url, id: 'frame', loaderId } } } as T;
        }
        case 'Runtime.evaluate':
          assert.match(String(params.expression), /observeDesktopActivity/);
          monitors++;
          return { result: { objectId: 'activity' } } as T;
        case 'Runtime.callFunctionOn': {
          const code = String(params.functionDeclaration);
          if (code.includes('this.sample(true)')) {
            sample++;
            const generation = mode === 'input' && sample > 1 ? 2 : 1;
            const state = mode === 'busy' || mode === 'unknown' ? mode : 'idle';
            return { result: { value: { state, generation } } } as T;
          }
          if (code.includes('this.close()')) monitorCloses++;
          else assert.match(code, /this.stable\(n\)/);
          return { result: { value: true } } as T;
        }
        case 'Runtime.releaseObject': return {} as T;
        default: throw new Error('Unexpected method');
      }
    },
  };
  const updates: LinuxUpdates = {
    fallback, async initial() { return mode === 'recover' ? offer : fallback; },
    async candidate() {
      attempts++;
      if (mode === 'offline') throw new Error('private-share');
      if (mode === 'recover') return;
      return {
        ...(mode === 'same' ? fallback : offer),
        valid() { return mode !== 'withdrawn' || nextTicks === 0; },
        async accept() {
          if (mode === 'interrupted') throw new Error('private-share');
          accepted++;
        },
        async reject() { rejected++; },
      };
    },
    report(hash, phase, _windows, _mounted, detail) {
      states.push(hash + ':' + phase);
      if (detail) details.push(detail);
      if (phase !== 'waiting' && phase !== 'swapping' && phase !== 'failed') pipe.close();
    },
  };
  const timeout = setTimeout(pipe.close, 6500);
  try {
    await linuxSession(pipe, 71, () => {}, (scoped, entry) => {
      guards.add(scoped);
      const next = entry === offer.entry;
      return {
        alive: () => true,
        async prepare() {
          if (next) prepared++;
          if (next && (mode === 'broken' || mode === 'recover')) throw new Error('private-script');
        },
        async tick(receipts): Promise<Summary> {
          if (next) nextTicks++; else oldTicks++;
          const initialMismatch = mode === 'receipt' && !next && oldTicks === 1;
          if (!(mode === 'invisible' && next && nextTicks === 2)) receipts?.add(initialMismatch ? 'first' : target);
          return { windows: 1, counts: { 'no-thread': 1 } };
        },
        async pause() { if (!next) paused++; },
        async close() { closed++; },
      };
    }, updates);
  } finally { clearTimeout(timeout); }
  assert.equal(monitors, monitorCloses);
  assert(!calls.some(x => /reload|navigate|bringToFront|closeTarget|dispatch/i.test(x)));
  assert(!states.some(x => /private|file:/.test(x)));
  assert.equal(states.at(-1)?.endsWith(':offline'), true);
  return { states, details, attempts, prepared, paused, closed, oldTicks, nextTicks, accepted, rejected, guards: guards.size };
}

test('same release and offline feed leave the initial desktop mounted', async () => {
  for (const r of await Promise.all([exercise('same'), exercise('offline')])) {
    assert.equal(r.guards, 1);
    assert.equal(r.paused, 0);
    assert.equal(r.oldTicks, 2);
    assert.equal(r.attempts, 1);
    assert.deepEqual(r.states, ['old:waiting', 'old:mounted', 'old:offline']);
  }
});

test('busy, unresolved, changed windows, input and navigation do not pause the old worker or reject a release', async () => {
  const modes: Case[] = ['busy', 'unknown', 'input', 'navigation', 'window'];
  const expected = ['initial/activity-busy','initial/activity-unknown','preflight/input','preflight/navigation','initial/window-set'];
  for (const [i,r] of (await Promise.all(modes.map(exercise))).entries()) {
    assert.deepEqual(r.details.map(d => d.stage + '/' + d.reason), [expected[i]]);
    assert.equal(r.paused, 0);
    assert.equal(r.accepted + r.rejected, 0);
    assert.deepEqual(r.states, ['old:waiting', 'old:busy', 'old:offline']);
  }
});

test('the candidate needs two new receipts, the same page and a durable acceptance', async () => {
  const [ok, mismatch, broken, invisible, withdrawn, interrupted] = await Promise.all(
    (['success', 'receipt', 'broken', 'invisible', 'withdrawn', 'interrupted'] as const).map(exercise));
  for (const r of [ok!, mismatch!]) {
    assert.equal(r.accepted, 1);
    assert.equal(r.rejected, 0);
    assert.equal(r.guards, 2);
    assert.equal(r.closed, 2);
    assert.equal(r.nextTicks, 2);
    assert.deepEqual(r.states.slice(-3), ['old:swapping', 'next:updated', 'next:offline']);
  }
  assert.equal(mismatch!.oldTicks, ok!.oldTicks + 1);
  assert.equal(broken!.paused, 0);
  assert.deepEqual(broken!.details, [{stage:'prepare',reason:'new-worker',target:'next'}]);
  assert.deepEqual(invisible!.details, [{stage:'mount',reason:'new-worker',target:'next'}]);
  assert.equal(withdrawn!.details[0]?.reason, 'offer-changed');
  assert.deepEqual(interrupted!.details, [{stage:'commit',reason:'accept',target:'next'}]);
  assert.equal(broken!.rejected, 1);
  assert.equal(broken!.states.at(-2), 'old:rejected');
  assert.equal(invisible!.nextTicks, 2);
  assert.equal(invisible!.rejected, 1);
  assert.equal(invisible!.states.at(-2), 'old:recovered');
  for (const r of [withdrawn!, interrupted!]) {
    assert.equal(r.accepted + r.rejected, 0);
    assert.equal(r.paused, 1);
    assert.equal(r.states.at(-2), 'old:busy');
  }
});

test('if a previously selected entry cannot start, the same host recovers the packaged worker', async () => {
  const r = await exercise('recover');
  assert.equal(r.prepared, 1);
  assert.equal(r.guards, 2);
  assert.deepEqual(r.states, ['next:failed', 'old:waiting', 'old:mounted', 'old:offline']);
});
