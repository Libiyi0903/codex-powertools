import assert from 'node:assert/strict';
import test from 'node:test';
import type { HandoffHost, InputState, Request, Route, Source, Stage, Target } from '../../src/backend/session-handoff/host.ts';
import { createSessionHandoff } from '../../src/backend/session-handoff/session.ts';

function receipt({ source, operation, revision }: Request) {
  return { source: { ...source }, operation, revision };
}
function fixture() {
  const source: Source = { version: 1, scope: 'member-space', generation: 2, window: 'source', pane: 'left',
    project: 'orchid', thread: 'from' };
  const route: Route = { scope: source.scope, generation: 2, project: source.project, window: 'target', pane: 'right',
    workspaceLabel: '示例空间', projectLabel: '兰花', route: 'reserved-route' };
  const target: Target = { ...route, draft: 'unique-draft' };
  const draft = { target, stamp: 'v1', text: '', attachments: 0, typing: false, queued: 0, idle: true };
  const input: InputState = { state: 'idle', lastTurn: 'current', hasDraft: false, attachments: 0, typing: false, queued: 0 };
  const events: string[] = [], selection: string[][] = [], locks = new Map<Stage, string>();
  const listeners = new Set<() => void>();
  const host: HandoffHost = {
    capabilities: { history: true, generate: true, wait: true, prefill: true, send: true },
    current: () => ({ ...source }),
    onInvalidate(stop) { listeners.add(stop); return () => { listeners.delete(stop); }; },
    claim(req, stage) {
      if (locks.has(stage)) return false;
      locks.set(stage, req.operation);
      return true;
    },
    settle(req, stage, outcome) {
      assert.equal(locks.get(stage), req.operation);
      if (outcome === 'none' || (stage === 'generate' && outcome === 'done')) locks.delete(stage);
    },
    async list(req, cursor) {
      events.push('list');
      const entries = cursor ? [{ key: 'k2', position: 2 }, { key: 'k1', position: 1 }] :
        [{ key: 'k3', position: 3 }, { key: 'k2', position: 2 }];
      return { ...receipt(req), snapshot: 's2', total: 3, entries, next: cursor ? null : 'older' };
    },
    async read(req, snapshot, keys) {
      events.push('read');
      selection.push([...keys]);
      return { ...receipt(req), snapshot, visibleFinalOnly: true, complete: true,
        turns: keys.reverse().map(key => ({ key, user: '用户' + key.slice(-1),
          assistant: '最终' + key.slice(-1) + '\n```js\nlet x = 1;\n```\ntoken=MOCK_SENTINEL', attachments: ['a.png'] })) };
    },
    async facts(req) {
      return { ...receipt(req), facts: { root: 'D:/Orchid', branch: 'flower', checkedAt: '19:00' } };
    },
    async input(req) { events.push('input'); return { ...receipt(req), ...input }; },
    async wait(req, turn) {
      events.push('wait');
      input.state = 'idle';
      return { ...receipt(req), turn, outcome: 'completed' };
    },
    async generate(req, last, prompt) {
      events.push('generate');
      assert.equal(last, input.lastTurn);
      assert.doesNotMatch(prompt, /MOCK_SENTINEL|用户1|最终1/);
      assert.match(prompt, /上下文可能已压缩/);
      return { ...receipt(req), state: 'accepted', turn: 'summary' };
    },
    async final(req, turn) {
      events.push('final');
      return { ...receipt(req), turn, state: 'completed', complete: true, final: '## 接续\n请验证 token=MOCK_SENTINEL' };
    },
    async destination(req) { events.push('destination'); return { ...receipt(req), route: { ...route } }; },
    async create(req) {
      events.push('create');
      return { ...receipt(req), state: 'created', target: { ...target } };
    },
    async inspect(req, _target, expected) {
      events.push('inspect');
      const { text, ...state } = draft;
      return { ...receipt(req), ...state, exact: text === expected, target: { ...draft.target } };
    },
    async fill(req, to, stamp, text) {
      events.push('fill');
      assert.equal(stamp, draft.stamp);
      assert.deepEqual(to, target);
      assert.equal(draft.text, '');
      draft.text = text;
      draft.stamp = 'v2';
      return { ...receipt(req), target, state: 'written' };
    },
    async send(req, to, stamp, text) {
      events.push('send');
      assert.deepEqual(to, target);
      assert.equal(draft.stamp, stamp);
      assert.equal(text, draft.text);
      assert.doesNotMatch(text, /MOCK_SENTINEL/);
      return { ...receipt(req), target, state: 'started', matched: true, thread: 'new-thread', turn: 'started' };
    },
  };
  const session = createSessionHandoff(host);
  function reviewed() {
    session.importDraft('模拟任务\npassword=MOCK_SENTINEL');
    const rev = session.state().revision;
    session.review(rev, true);
    return rev;
  }
  const calls = (stage: string) => events.filter(event => event === stage).length;
  return { host, session, reviewed, events, calls, listeners, source, route, target, input, draft, selection };
}

test('C04 · changing purpose, exporting the selected original again and rechecking edits agree', async () => {
  const s = createSessionHandoff();
  const raw = ['PT-第二轮', 'SESSION_TOKEN=MOCK_Q', 'someone@example.test', 'alice.bob+tag@corp.internal',
    'dev@sub.local', 'ops@10.1.2.3', 'C:\\Users\\someone\\hidden\\demo.ts', 'https://git.internal/dev/repo'].join('\n');
  s.switchTo('exportChat');
  s.addTurn('unselected', 'irrelevant');
  s.addTurn('second', raw);
  s.select([2]);
  await s.exportMarkdown();
  const markdown = s.state().text;
  assert.match(markdown, /https:\/\/git\.internal\/dev\/repo/);
  assert.doesNotMatch(markdown, /unselected|MOCK_Q|@|someone/);
  s.review(s.state().revision, true);
  s.purpose({ purpose: 'external' });
  const switched = s.state();
  assert.equal(switched.reviewed, false);
  assert.ok(switched.removed.includes('身份'));
  assert.doesNotMatch(switched.text, /@|someone|git\.internal/);
  assert.equal(switched.text.match(/〔身份〕/g)?.length, 4);
  await s.exportMarkdown();
  assert.equal(s.state().text, switched.text);
  assert.ok(s.state().removed.includes('身份'));
  s.edit(raw);
  assert.equal(s.state().text, 'PT-第二轮\n〔凭据〕\n〔身份〕\n〔身份〕\n〔身份〕\n〔身份〕\n〔路径〕\n〔链接〕');
  assert.ok(s.state().removed.includes('身份'));
  s.purpose({ purpose: 'custom', base: 'external', hideIdentity: false, hideLinks: true });
  assert.doesNotMatch(s.state().text, /@/); // A policy change cannot bring back removed values.
  await s.exportMarkdown();
  const custom = s.state().text;
  assert.match(custom, /someone@example\.test/);
  assert.doesNotMatch(custom, /@〔链接〕|MOCK_Q|git\.internal/);
  s.edit(raw);
  assert.ok(custom.includes(s.state().text));
  assert.ok(!s.state().removed.includes('身份'));
});

test('on-demand metadata only, ordered selected bodies only, no AI even when handoff is enabled', async () => {
  const { session, events, selection } = fixture();
  session.switchTo('exportChat');
  assert.deepEqual(events, []);
  await session.list();
  assert.deepEqual(events, ['list', 'list']);
  session.select([3, 1, 1]);
  await session.exportMarkdown();
  assert.deepEqual(selection, [['k1', 'k3']]);
  assert.match(session.state().text, /用户1[\s\S]*最终1[\s\S]*用户3[\s\S]*最终3/);
  assert.doesNotMatch(session.state().text, /MOCK_SENTINEL|用户2|最终2/);
  assert.deepEqual(events, ['list', 'list', 'read']);
  session.select([]);
  assert.equal(session.state().text, '');
});

for (const change of ['rollback', 'extra', 'missing', 'wrong pane', 'unverified', 'truncated'] as const)
  test('refuse partial or stale selection / ' + change, async () => {
    const { session, host } = fixture();
    session.switchTo('exportChat');
    await session.list();
    const read = host.read!;
    host.read = async (...args) => {
      const result = await read(...args);
      if (change === 'rollback') result.snapshot = 's1';
      if (change === 'extra') result.turns.push({ key: 'k4', user: 'private', assistant: 'private' });
      if (change === 'missing') result.turns.pop();
      if (change === 'wrong pane') result.source.pane = 'neighbor';
      if (change === 'unverified') Object.assign(result, { visibleFinalOnly: false });
      if (change === 'truncated') Object.assign(result, { complete: false });
      return result;
    };
    await session.exportMarkdown();
    assert.equal(session.state().text, '');
    assert.match(session.state().status, /未导出/);
  });

test('missing capabilities never infer a write route from a method or the focused composer', async () => {
  const { host, events } = fixture();
  host.capabilities = {};
  const s = createSessionHandoff(host);
  s.showInstruction();
  assert.match(s.state().prompt, /目标与约束/);
  s.importDraft('manual');
  const rev = s.state().revision;
  s.review(rev, true);
  await s.generate();
  await s.prefillOnly(rev);
  await s.ask(rev);
  await s.confirm(rev, -1);
  assert.deepEqual(events, []);
  assert.ok(!s.state().canGenerate && !s.state().canPrefill && !s.state().canExecute);
});

for (const guard of [{ hasDraft: true }, { attachments: 1 }, { typing: true }, { queued: 2 }, { state: 'unknown' }] as const)
  test('source composer preserved / ' + Object.keys(guard), async () => {
    const { input, session, calls } = fixture();
    Object.assign(input, guard);
    const before = { ...input };
    await session.generate();
    assert.deepEqual(input, before);
    assert.equal(calls('generate'), 0);
  });

test('wait only by choice, same completed turn only, double generation deduplicated and final matched', async () => {
  const { input, session, events, calls } = fixture();
  input.state = 'busy';
  session.requirements('测试 token=MOCK_SENTINEL');
  await session.generate();
  assert.deepEqual(events, ['input']);
  assert.equal(session.state().waiting, true);
  await Promise.all([session.generate(true), session.generate(true)]);
  assert.deepEqual(events, ['input', 'wait', 'input', 'generate', 'final']);
  assert.equal(calls('create'), 0);
  assert.match(session.state().text, /D:\/Orchid[\s\S]*flower[\s\S]*请验证/);
  assert.doesNotMatch(session.state().text, /MOCK_SENTINEL/);
  assert.equal(session.state().reviewed, false);
});

for (const reason of ['cancel', 'interrupted', 'failed', 'different turn', 'queued', 'new draft', 'busy again'])
  test('wait aborts safely / ' + reason, async () => {
    const { host, session, input, calls } = fixture();
    input.state = 'busy';
    await session.generate();
    host.wait = async (req, turn) => {
      input.state = reason === 'busy again' ? 'busy' : 'idle';
      if (reason === 'different turn') input.lastTurn = 'other';
      if (reason === 'queued') input.queued++;
      if (reason === 'new draft') input.hasDraft = true;
      return { ...receipt(req), turn, outcome: reason === 'interrupted' || reason === 'failed' ? reason : 'completed' };
    };
    if (reason === 'cancel') session.cancel();
    await session.generate(true);
    assert.equal(calls('generate'), 0);
  });

test('definite generation failure can be retried, unreadable success re-reads only the same operation', async () => {
  const { host, session, calls } = fixture();
  const final = host.final!;
  let n = 0, op = '';
  host.final = async (req, turn) => {
    if (++n === 1) return { ...receipt(req), state: 'failed', turn };
    if (n === 2) {
      op = req.operation;
      return { ...receipt(req), state: 'unreadable', turn };
    }
    assert.equal(req.operation, op);
    assert.equal(turn, 'summary');
    return final(req, turn);
  };
  await session.generate();
  assert.match(session.state().status, /可能再次消耗额度/);
  await session.generate();
  assert.equal(session.state().unreadable, true);
  await session.generate();
  await session.reread();
  assert.equal(calls('generate'), 2);
  assert.match(session.state().text, /请验证/);
});

for (const wrong of ['turn', 'operation', 'thread', 'truncated', 'unknown', 'throws'])
  test('never use the latest reply instead of exact final / ' + wrong, async () => {
    const { host, session, calls } = fixture();
    const final = host.final!;
    host.final = async (...args) => {
      const result = await final(...args);
      if (wrong === 'turn') result.turn = 'other';
      if (wrong === 'operation') result.operation = 'other';
      if (wrong === 'thread') result.source.thread = 'other';
      if (wrong === 'truncated') Object.assign(result, { complete: false });
      if (wrong === 'unknown') return { ...receipt(args[0]), turn: args[1], state: 'unknown' };
      if (wrong === 'throws') throw Error('MOCK_SENTINEL');
      return result;
    };
    await session.generate();
    await session.generate();
    assert.equal(calls('generate'), 1);
    assert.match(session.state().status, /核对原会话/);
    assert.equal(session.state().text, '');
    assert.doesNotMatch(JSON.stringify(session.state()), /MOCK_SENTINEL/);
  });

test('prefill has zero sends. Execution rechecks the same target and consumes confirmation exactly once', async () => {
  const { session, reviewed, draft, calls } = fixture();
  const revision = reviewed();
  await session.confirm(revision, session.state().confirm?.token ?? -1);
  await Promise.all([session.prefillOnly(revision), session.prefillOnly(revision)]);
  assert.equal(draft.text, session.state().text);
  assert.match(session.state().status, /已预填，未发送/);
  assert.equal(calls('send'), 0);
  await session.ask(revision);
  assert.equal(session.state().confirm?.text, draft.text);
  assert.equal(calls('send'), 0);
  const token = session.state().confirm!.token;
  await Promise.all([session.confirm(revision, token), session.confirm(revision, token)]);
  await session.ask(revision);
  await session.confirm(revision, session.state().confirm?.token ?? -1);
  assert.equal(calls('create'), 1);
  assert.equal(calls('fill'), 1);
  assert.equal(calls('send'), 1);
  assert.equal(session.state().status, '已开始。');
});

for (const change of ['cancel', 'edit', 'purpose', 'project', 'pane', 'workspace', 'route', 'label'])
  test('confirmation binds revision, route and project / ' + change, async () => {
    const { session, reviewed, calls, route } = fixture();
    const revision = reviewed();
    await session.ask(revision);
    assert.equal(calls('create'), 0);
    if (change === 'cancel') session.cancel();
    if (change === 'edit') session.edit('edited token=MOCK_SENTINEL');
    if (change === 'purpose') session.purpose({ purpose: 'external' });
    if (change === 'project') route.project = 'other-project-with-same-name';
    if (change === 'workspace') route.scope = 'other';
    if (change === 'pane') route.pane = 'left';
    if (change === 'route') route.route = 'other';
    if (change === 'label') route.projectLabel = 'other';
    await session.confirm(revision, session.state().confirm?.token ?? -1);
    assert.equal(calls('create'), 0);
    assert.equal(calls('send'), 0);
    assert.equal(session.state().confirm, undefined);
    assert.doesNotMatch(session.state().text, /MOCK_SENTINEL/);
  });

for (const change of [{ text: 'keep me' }, { queued: 1 }, { typing: true }, { idle: false }, { attachments: 1 }])
  test('preserves existing target / ' + Object.keys(change), async () => {
    const { session, reviewed, draft, calls } = fixture();
    Object.assign(draft, change);
    const before = structuredClone(draft);
    const rev = reviewed();
    await session.ask(rev);
    await session.confirm(rev, session.state().confirm?.token ?? -1);
    await session.prefillOnly(rev);
    assert.deepEqual(draft, before);
    assert.equal(calls('fill'), 0);
    assert.equal(calls('send'), 0);
    assert.equal(calls('create'), 1);
    assert.match(session.state().status, /复制/);
  });

for (const reason of ['wrong draft', 'wrong window', 'wrong pane', 'wrong identity', 'same source', 'missing draft',
  'wrong project', 'stale operation', 'missing receipt', 'lost create', 'truncation', 'attachment added', 'draft edited'])
  test('target failure stops at reviewed preview / ' + reason, async () => {
    const { host, session, reviewed, draft, target, calls } = fixture();
    if (reason === 'wrong draft') draft.target = { ...target, draft: 'wrong' };
    if (reason === 'wrong window') target.window = 'other';
    if (reason === 'wrong pane') target.pane = 'other';
    if (reason === 'wrong identity') target.scope = 'other';
    if (reason === 'wrong project') target.project = 'other';
    if (reason === 'same source') target.draft = 'from';
    if (reason === 'missing draft') target.draft = '';
    const create = host.create!, fill = host.fill!;
    host.create = async (...args) => {
      const result = await create(...args);
      if (reason === 'stale operation') result.operation = 'other';
      if (reason === 'missing receipt') throw Error('lost');
      if (reason === 'lost create') return { ...receipt(args[0]), state: 'unknown' };
      return result;
    };
    host.fill = async (...args) => {
      const result = await fill(...args);
      if (reason === 'truncation') draft.text = draft.text.slice(0, 50);
      if (reason === 'attachment added') draft.attachments++;
      if (reason === 'draft edited') draft.text += 'user edit';
      return result;
    };
    const rev = reviewed();
    await session.ask(rev);
    await session.confirm(rev, session.state().confirm?.token ?? -1);
    await session.prefillOnly(rev);
    assert.equal(calls('create'), 1);
    assert.equal(calls('fill'), ['truncation', 'attachment added', 'draft edited'].includes(reason) ? 1 : 0);
    assert.equal(calls('send'), 0);
    assert.match(session.state().text, /模拟任务/);
    assert.match(session.state().status, /复制/);
  });

test('only definitive negatives allow recovery. Reuse an already created empty draft', async () => {
  const { host, session, reviewed, calls, draft } = fixture();
  const create = host.create!, fill = host.fill!;
  let noTarget = true, noWrite = true;
  host.create = async (...args) => {
    if (noTarget) { noTarget = false; return { ...receipt(args[0]), state: 'none' }; }
    return create(...args);
  };
  host.fill = async (...args) => {
    if (noWrite) { noWrite = false; return { ...receipt(args[0]), target: args[1], state: 'none' }; }
    return fill(...args);
  };
  const rev = reviewed();
  await session.prefillOnly(rev);
  assert.match(session.state().status, /新建失败/);
  await session.prefillOnly(rev);
  assert.match(session.state().status, /已创建，未填入/);
  await session.prefillOnly(rev);
  assert.equal(calls('create'), 1);
  assert.equal(calls('send'), 0);
  assert.equal(draft.text, session.state().text);
});

for (const failure of ['timeout', 'wrong target', 'stale operation', 'no turn', 'unmatched', 'different thread', 'unknown', 'none'])
  test('send is never repeated after dispatch, including remount / ' + failure, async () => {
    const { host, session, reviewed, calls, draft } = fixture();
    if (failure === 'different thread') draft.target.thread = 'other-thread';
    const send = host.send!;
    host.send = async (...args) => {
      const result = await send(...args);
      if (failure === 'timeout') throw Error('disconnected');
      if (failure === 'wrong target') result.target = { ...result.target, draft: 'other' };
      if (failure === 'stale operation') result.operation = 'stale';
      if (failure === 'no turn') Object.assign(result, { turn: '' });
      if (failure === 'unmatched') Object.assign(result, { matched: false });
      if (failure === 'unknown' || failure === 'none') return { ...receipt(args[0]), target: args[1], state: failure };
      return result;
    };
    const rev = reviewed();
    await session.ask(rev);
    const token = session.state().confirm!.token;
    await Promise.all([session.confirm(rev, token), session.confirm(rev, token)]);
    await session.ask(rev);
    await session.confirm(rev, session.state().confirm?.token ?? -1);
    assert.match(session.state().status, failure === 'none' ? /未发送/ : /发送结果待核对/);
    assert.equal(draft.text, session.state().text);
    session.invalidate();
    const other = createSessionHandoff(host);
    other.importDraft('second');
    const next = other.state().revision;
    other.review(next, true);
    await other.ask(next);
    await other.confirm(next, other.state().confirm?.token ?? -1);
    assert.equal(calls('send'), 1);
    assert.equal(calls('create'), 1);
  });

test('all panes share the adapter claim. A prefilled draft changed outside the panel cannot be sent', async () => {
  const { host, session, reviewed, calls, draft } = fixture();
  const other = createSessionHandoff(host);
  other.importDraft('other');
  const rev = reviewed(), next = other.state().revision;
  other.review(next, true);
  await Promise.all([session.prefillOnly(rev), other.prefillOnly(next)]);
  assert.equal(calls('create'), 1);
  assert.equal(calls('fill'), 1);
  await session.ask(rev);
  draft.text = 'user edit';
  await session.confirm(rev, session.state().confirm?.token ?? -1);
  assert.equal(draft.text, 'user edit');
  assert.equal(calls('send'), 0);
});

for (const change of ['source', 'member', 'generation', 'project', 'pane', 'window', 'notify', 'disabled', 'cancel'])
  test('abort outstanding generation and reject late results / ' + change, async () => {
    const { host, session, reviewed, listeners, source, calls } = fixture();
    const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const final = host.final!;
    host.final = async (...args) => {
      started.resolve();
      await gate.promise;
      return final(...args);
    };
    reviewed();
    const task = session.generate();
    await started.promise;
    if (change === 'source') source.thread = 'another';
    if (change === 'member') source.scope = 'another';
    if (change === 'generation') source.generation++;
    if (change === 'project') source.project = 'other';
    if (change === 'pane') source.pane = 'other';
    if (change === 'window') source.window = 'other';
    if (change === 'notify') for (const stop of listeners) stop();
    if (change === 'disabled') session.configure({ enabled: false, exportChat: true, handoff: true });
    if (change === 'cancel') session.cancel();
    gate.resolve();
    await task;
    if (change !== 'cancel') {
      assert.equal(session.state().closed, true);
      assert.equal(session.state().text, '');
      assert.equal(listeners.size, 0);
    } else {
      assert.match(session.state().text, /模拟任务/);
      assert.equal(session.state().canGenerate, false);
    }
    assert.equal(calls('send'), 0);
  });

test('a cancelled confirmation cannot authorize a second dialog for the same revision', async () => {
  const { session, reviewed, calls } = fixture();
  const rev = reviewed();
  await session.ask(rev);
  const stale = session.state().confirm!.token;
  session.cancel();
  await session.ask(rev);
  const fresh = session.state().confirm!.token;
  assert.notEqual(stale, fresh);
  await session.confirm(rev, stale);
  assert.equal(calls('create'), 0);
  await session.confirm(rev, fresh);
  assert.equal(calls('send'), 1);
});

for (const stage of ['create', 'fill', 'send'] as const)
  test('identity changes during ' + stage + ' stop all later actions and clear the private view', async () => {
    const { session, reviewed, host, calls, source } = fixture();
    const rev = reviewed();
    const create = host.create!, fill = host.fill!, send = host.send!;
    if (stage === 'create') host.create = async (...args) => {
      const result = await create(...args);
      source.scope = 'other-member';
      return result;
    };
    if (stage === 'fill') host.fill = async (...args) => {
      const result = await fill(...args);
      source.scope = 'other-member';
      return result;
    };
    if (stage === 'send') host.send = async (...args) => {
      const result = await send(...args);
      source.scope = 'other-member';
      return result;
    };
    await session.ask(rev);
    await session.confirm(rev, session.state().confirm!.token);
    assert.equal(session.state().closed, true);
    assert.equal(session.state().text, '');
    assert.equal(session.state().confirm, undefined);
    assert.equal(calls('fill'), stage === 'create' ? 0 : 1);
    assert.equal(calls('send'), stage === 'send' ? 1 : 0);
  });

test('export shutdown does not discard an independent handoff or expose a late reply', async () => {
  const { session, reviewed, host } = fixture();
  reviewed();
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const read = host.read!;
  host.read = async (...args) => {
    started.resolve();
    await gate.promise;
    return read(...args);
  };
  session.switchTo('exportChat');
  await session.list();
  const work = session.exportMarkdown();
  await started.promise;
  session.configure({ enabled: true, handoff: true, exportChat: false });
  gate.resolve();
  await work;
  assert.equal(session.state().mode, 'handoff');
  assert.match(session.state().text, /模拟任务/);
  assert.doesNotMatch(session.state().text, /用户1|最终1/);
  assert.equal(session.state().count, 0);
});

test('a host without an atomic claim, or with prefill only, never exposes execution', async () => {
  const { host, calls } = fixture();
  const readOnly = createSessionHandoff({ ...host, claim: undefined });
  assert.equal(readOnly.state().canExecute, false);
  assert.equal(readOnly.state().canPrefill, false);
  assert.equal(readOnly.state().canGenerate, false);
  const prefill = createSessionHandoff({ ...host, capabilities: { prefill: true } });
  prefill.importDraft('仅预填');
  const rev = prefill.state().revision;
  prefill.review(rev, true);
  await prefill.ask(rev);
  assert.equal(prefill.state().confirm, undefined);
  await prefill.prefillOnly(rev);
  assert.equal(calls('fill'), 1);
  assert.equal(calls('send'), 0);
});

test('one generation request across simultaneous panes with the same source', async () => {
  const { host, session, calls } = fixture();
  const other = createSessionHandoff(host);
  await Promise.all([session.generate(), other.generate()]);
  assert.equal(calls('generate'), 1);
  assert.equal(calls('final'), 1);
});

test('cancel while the receipt is missing leaves the target locked and ignores late success', async () => {
  const { host, session, reviewed, calls } = fixture();
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const send = host.send!;
  host.send = async (...args) => {
    const reply = await send(...args);
    started.resolve();
    await gate.promise;
    return reply;
  };
  const rev = reviewed();
  await session.ask(rev);
  const token = session.state().confirm!.token;
  const task = session.confirm(rev, token);
  await started.promise;
  session.cancel();
  gate.resolve();
  await task;
  await session.ask(rev);
  await session.confirm(rev, token);
  assert.match(session.state().status, /发送结果待核对/);
  assert.equal(calls('send'), 1);
});
