import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import test, { type TestContext } from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { desktopActivity } from '../../scripts/desktop-activity.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import type { ActivitySnapshot } from '../../src/backend/maintenance/idle-update.ts';

type Operation = 'install' | 'sample' | 'stable';
type Document = {
  auxiliary?:boolean;
  dot?:ActivitySnapshot['dot'];
  dotIssue?:string;
  frame: string; state: ActivitySnapshot['state']; generation: number;
  before?: (operation: Operation) => void | Promise<void>;
  failure?: 'navigation' | 'transport' | 'missing-handle' | 'malformed' | 'frozen' | 'bad-proof';
};
type Session = { target: string; handle?: string; events: string[] };

// Use one synthetic browser transport and independent sessions for each window.
// The observer itself is covered by desktop-activity.test.ts. This fixture only
// speaks the transport protocol and checks object ownership and final release.
function fixture(t: TestContext) {
  const controller = new AbortController();
  const sessions = new Map<string, Session>();
  const documents = new Map<string, Document>();
  const violations: string[] = [];
  const targets: string[] = [];
  function add(target: string) {
    const page: Document = { frame: 'app://codex/', state: 'idle', generation: 2 + documents.size };
    targets.push(target);
    documents.set(target, page);
    return page;
  }
  const fast = add('fast'), slow = add('slow');
  const pipe: DesktopPipe = {
    signal: controller.signal,
    close: () => controller.abort(),
    async rpc<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
      if (method === 'Target.getTargets') {
        return { targetInfos: [
          { type: 'page', url: 'https://example.invalid/', targetId: 'external' },
          { type: 'worker', url: 'app://codex/', targetId: 'worker' },
          ...targets.map(targetId => ({ type: 'page', url: 'app://codex/', targetId })),
        ] } as T;
      }
      if (method === 'Target.attachToTarget') {
        const target = String(params.targetId);
        if (params.flatten !== true || !documents.has(target)) violations.push('unexpected target ' + target);
        const id = 'session-' + sessions.size;
        sessions.set(id, { target, events: [] });
        return { sessionId: id } as T;
      }
      const id = sessionId ?? String(params.sessionId);
      const session = sessions.get(id);
      if (!session || session.events.includes('detach')) {
        violations.push('missing or retired session: ' + id);
        throw new Error('Unknown session');
      }
      const page = documents.get(session.target)!;
      if (method === 'Target.detachFromTarget') {
        session.events.push('detach');
        return {} as T;
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: page.frame } } } as T;
      if (method === 'Runtime.evaluate') {
        if (params.returnByValue !== false || !String(params.expression).includes('observeDesktopActivity')) {
          violations.push('unexpected page evaluation');
        }
        session.events.push('install');
        await page.before?.('install');
        if (page.failure === 'missing-handle') return { result: {} } as T;
        session.handle = 'handle-' + id;
        return { result: { objectId: session.handle } } as T;
      }
      if (!session.handle || params.objectId !== session.handle) violations.push('wrong page handle');
      if (method === 'Runtime.releaseObject') {
        session.events.push('release');
        return {} as T;
      }
      const declaration = String(params.functionDeclaration);
      if (method !== 'Runtime.callFunctionOn' || params.returnByValue !== true || params.awaitPromise !== true) {
        violations.push('unexpected RPC ' + method);
      }
      if (declaration.includes('this.close(')) {
        session.events.push('close');
        return { result: { value: true } } as T;
      }
      const proof = declaration.includes('this.stable(');
      if (!proof && !declaration.includes('this.sample(')) violations.push('unknown page method');
      const op = proof ? 'stable' : 'sample';
      session.events.push(op);
      await page.before?.(op);
      if (page.failure === 'navigation') return { exceptionDetails: { text: 'Document replaced' } } as T;
      if (page.failure === 'transport') throw new Error('Synthetic disconnection');
      if (proof) {
        const args = params.arguments as { value: number }[];
        const stable = page.state === 'idle' && args[0]?.value === page.generation;
        return { result: { value: page.failure === 'bad-proof' ? 'true' : stable } } as T;
      }
      const state = page.failure === 'frozen' ? 'unknown' : page.state;
      const generation = page.failure === 'malformed' ? '2' : page.generation;
      return { result: { value: { state, generation, auxiliary:page.auxiliary, dot:page.dot, dotIssue:page.dotIssue, privateField: 'never forward' } } } as T;
    },
  };
  const monitor = desktopActivity(pipe);
  async function released() {
    await drain();
    for (const session of sessions.values()) {
      const cleanup = session.events.filter(event => ['close', 'release', 'detach'].includes(event));
      assert.deepEqual(cleanup, session.handle ? ['close', 'release', 'detach'] : ['detach']);
    }
    assert.deepEqual(violations, []);
  }
  t.after(async () => {
    monitor.close();
    pipe.close();
    await released();
  });
  return { fast, slow, targets, add, sessions, monitor, pipe, released };
}

test('Dot results are aggregated without weakening any other window or leaking page details',async t=>{
  const {monitor,fast,slow,pipe}=fixture(t);
  for(let i=0;i<12;i++){
    fast.dot='idle';
    const sample=await monitor.sample();
    assert.deepEqual(sample,{state:'idle',dot:'idle',generation:sample.generation});
    assert.equal(getEventListeners(pipe.signal,'abort').length,1);
    monitor.close();
    assert.equal(getEventListeners(pipe.signal,'abort').length,0);
  }
  slow.dot='busy';
  assert.equal((await monitor.sample()).state,'busy');
  fast.dot='unknown';
  fast.dotIssue='topics';
  const missing=await monitor.sample();
  assert.equal(missing.state,'unknown');
  assert.equal(missing.dotIssue,'topics');
  fast.dotIssue='private-name';
  assert.equal((await monitor.sample()).dotIssue,undefined);
  fast.dotIssue=undefined;
  fast.dot='idle';
  slow.dot='idle';
  slow.state='busy';
  const result=await monitor.sample();
  assert.equal(result.state,'busy');
  assert.equal(result.dot,'idle');
});

test('a detached tool cannot authorize without a verified application window',async t=>{
  const {monitor,fast,slow}=fixture(t);
  fast.auxiliary=true;
  assert.equal((await monitor.sample()).state,'idle');
  fast.state='busy';
  assert.equal((await monitor.sample()).state,'busy');
  slow.auxiliary=true;
  fast.state='idle';
  assert.equal((await monitor.sample()).state,'unknown');
});

test('leaving a busy Dot does not clear the veto on the next local page or after a reconnect',async t=>{
  const {monitor,fast,slow}=fixture(t);
  fast.dot='busy';
  assert.equal((await monitor.sample()).state,'busy');
  fast.dot=undefined;
  slow.dot='idle';
  for(let i=0;i<2;i++){
    const missing=await monitor.sample();
    assert.equal(missing.state,'unknown');
    assert.equal(missing.dotIssue,'subscription');
  }
  fast.dot='idle';
  assert.equal((await monitor.sample()).state,'idle');
});

test('idle requires every app window and unchanged generations, regardless of target enumeration order', async t => {
  const { monitor, fast, slow, targets, sessions } = fixture(t);
  const first = await monitor.sample();
  assert.deepEqual(first, { state: 'idle', generation: first.generation });
  assert.ok(Number.isSafeInteger(first.generation));
  targets.reverse();
  assert.deepEqual(await monitor.sample(), first);
  assert.equal(sessions.size, 2);
  slow.generation++;
  const changed = await monitor.sample();
  assert.equal(changed.state, 'idle');
  assert.notEqual(changed.generation, first.generation);
  for (const page of [fast, slow]) {
    page.state = 'busy';
    assert.equal((await monitor.sample()).state, 'busy');
    page.state = 'idle';
    const recovered = await monitor.sample();
    assert.equal(recovered.state, 'idle');
    assert.notEqual(recovered.generation, changed.generation);
  }
});

test('a window opening or disappearing invalidates the previous quiet interval and closes every old lease', async t => {
  const { monitor, add, targets, released } = fixture(t);
  let previous = await monitor.sample();
  for (const mutate of [() => add('new'), () => targets.shift()]) {
    mutate();
    assert.equal((await monitor.sample()).state, 'unknown');
    await released();
    const next = await monitor.sample();
    assert.equal(next.state, 'idle');
    assert.notEqual(next.generation, previous.generation);
    previous = next;
  }
});

test('a regressing or negative page generation cannot establish idle', async t => {
  const { monitor, fast } = fixture(t);
  await monitor.sample();
  fast.generation--;
  assert.equal((await monitor.sample()).state, 'unknown');
  fast.generation = -1;
  assert.equal((await monitor.sample()).state, 'unknown');
});

test('no windows, duplicate IDs and an untrusted frame cannot establish an idle desktop', async t => {
  const { monitor, fast, targets, sessions } = fixture(t);
  targets.length = 0;
  assert.equal((await monitor.sample()).state, 'unknown');
  targets.push('fast', 'fast');
  assert.equal((await monitor.sample()).state, 'unknown');
  assert.equal(sessions.size, 0);
  targets.pop();
  fast.frame = 'https://example.invalid/';
  assert.equal((await monitor.sample()).state, 'unknown');
  assert.equal([...sessions.values()][0]!.events.includes('install'), false);
});

for (const error of ['navigation', 'transport', 'missing-handle', 'malformed', 'frozen', 'bad-proof'] as const) {
  test('one window invalidates the desktop snapshot on ' + error, async t => {
    const { monitor, slow, released } = fixture(t);
    const initial = await monitor.sample();
    if (error === 'missing-handle') monitor.close();
    slow.failure = error;
    assert.equal((await monitor.sample()).state, 'unknown');
    await released();
    delete slow.failure;
    const recovered = await monitor.sample();
    assert.equal(recovered.state, 'idle');
    assert.notEqual(recovered.generation, initial.generation);
  });
}

function hold(document: Document, step: Operation) {
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  document.before = operation => {
    if (operation !== step) return;
    delete document.before;
    started.resolve();
    return gate.promise;
  };
  return { started: started.promise, resume: gate.resolve };
}

test('the final proof rechecks a fast window after input while waiting for the slow window', async t => {
  const { monitor, fast, slow, sessions } = fixture(t);
  const first = await monitor.sample();
  const gate = hold(slow, 'sample');
  const pending = monitor.sample();
  await gate.started;
  await drain();
  fast.generation++;
  gate.resume();
  assert.equal((await pending).state, 'unknown');
  const early = [...sessions.values()].find(entry => entry.target === 'fast')!;
  assert.equal(early.events.filter(event => event === 'stable').length, 2);
  assert.notEqual((await monitor.sample()).generation, first.generation);
});

for (const step of ['sample', 'stable'] as const) {
  test('a window appearing during ' + step + ' invalidates the snapshot', async t => {
    const { monitor, slow, add } = fixture(t);
    const gate = hold(slow, step);
    const pending = monitor.sample();
    await gate.started;
    add('later');
    gate.resume();
    assert.equal((await pending).state, 'unknown');
  });
}

for (const step of ['install', 'sample', 'stable'] as const) {
  test('close during ' + step + ' releases even late handles and prevents a stale result', async t => {
    const { monitor, slow, released } = fixture(t);
    const gate = hold(slow, step);
    const pending = monitor.sample();
    await gate.started;
    monitor.close();
    gate.resume();
    assert.equal((await pending).state, 'unknown');
    await released();
    assert.equal((await monitor.sample()).state, 'idle');
  });
}

test('pipe abort releases observers and refuses to sample a disconnected desktop', async t => {
  const { monitor, slow, pipe, sessions, released } = fixture(t);
  const gate = hold(slow, 'sample');
  const pending = monitor.sample();
  await gate.started;
  assert.equal((await monitor.sample()).state, 'unknown');
  pipe.close();
  gate.resume();
  assert.equal((await pending).state, 'unknown');
  await released();
  assert.equal((await monitor.sample()).state, 'unknown');
  assert.equal(sessions.size, 2);
});
