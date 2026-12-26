import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createHandoffContent, type Privacy } from '../../src/backend/session-handoff/content.ts';
import { listVisibleTurns } from '../../src/backend/session-handoff/host.ts';
import { createSessionHandoff, sessionHandoffFactorySource } from '../../src/backend/session-handoff/session.ts';

const content = createHandoffContent();
const facts = { root: 'D:\\Orchid', branch: 'orchid-next', commit: 'abab0123', checkedAt: '2026-12-26', changes: ['ui.ts'] };
const custom: Privacy = { purpose: 'custom', base: 'external', hideIdentity: false, hideLinks: false,
  hideProject: false, hidePaths: false };

for (const policy of [{ purpose: 'project' }, { purpose: 'markdown' }, { purpose: 'external' }, custom] as Privacy[]) {
  test('credentials always removed from text, code, links, files and project fields / ' + policy.purpose, () => {
    const input = [
      '```sh', 'Authorization: Bearer MOCK_A', 'cookie: a=MOCK_B; b=MOCK_C', 'Set-Cookie: sid=MOCK_D',
      'export OPENAI_API_KEY="MOCK_E"', 'password: "with space MOCK_F"', '{"access_token":"MOCK_G"}',
      'token=MOCK_H', '口令：MOCK_I', 'https://dev:MOCK_J@host.local/x', 'https://mock.test/?api_key=MOCK_K&ok=1',
      'ghp_MOCK_LLLLLLLL', 'sk-proj-MOCK_MMMMMMMMMM', 'Bearer MOCK_N', 'eyJMOCK_O.abc.def',
      '-----BEGIN OPENSSH PRIVATE KEY-----', 'MOCK_P', '-----END OPENSSH PRIVATE KEY-----',
      'SESSION_TOKEN=MOCK_Q', 'https://example.test/path?sig=MOCK_R', '```',
    ].join('\n');
    const turn = { key: 'k', user: input, assistant: 'ok', attachments: ['ghp_MOCK_SSSSSS.txt', 'sk-proj-MOCK_TTTT.txt'] };
    const md = content.markdown([turn], [1]);
    const source = content.draft(md, { ...facts, changes: ['token=MOCK_U'], environment: 'secret=MOCK_V' });
    for (const item of [source, content.instruction(input)]) {
      const result = content.sanitize(item, policy, facts);
      assert.doesNotMatch(result.text, /MOCK_/);
      assert.ok(result.removed.includes('凭据'));
      assert.equal(content.sanitize(result.text, policy, facts).text, result.text);
    }
  });
}

test('C04 · mask whole addresses before bare hosts, including custom identity and link settings', () => {
  const addresses = ['someone@example.test', 'alice.bob+tag@corp.internal', 'dev@sub.local', 'ops@10.1.2.3',
    'legit@example.test', 'git@example.test', 'user@team.sub.corp', 'dev.test@company.local',
    'dev@desktop-123.local', "o'connor@corp.internal", 'build!bot@company.local'];
  const input = addresses.join('\n');
  for (const policy of [{ purpose: 'external' }, { ...custom, hideIdentity: true, hideLinks: true }] as const) {
    const result = content.sanitize(input, policy);
    assert.deepEqual(result.text.split('\n'), addresses.map(() => '〔身份〕'));
    assert.deepEqual(result.removed, ['身份']);
    assert.equal(content.sanitize(result.text, policy).text, result.text);
  }
  const linksOnly = { ...custom, hideLinks: true };
  const result = content.sanitize(input + '\nteam.sub.corp/path\n10.1.2.3\nmailto:someone@example.test', linksOnly);
  assert.equal(result.text, input + '\n〔链接〕\n〔链接〕\n〔链接〕');
  assert.deepEqual(result.removed, ['链接']);
});

test('C04 · recheck old partial masks and still hide standalone hosts after punctuation', () => {
  const prior = content.sanitize('someone@〔链接〕', { purpose: 'external' });
  assert.deepEqual(prior, { text: '〔身份〕', removed: ['身份'] });
  for (const policy of [{ purpose: 'external' }, { ...custom, hideLinks: true }] as const) {
    const result = content.sanitize('.private.internal log+server.lan +10.1.2.3 git@private git@host/path user@desktop-123', policy);
    assert.equal(result.text, '.〔链接〕 log+〔链接〕 +〔链接〕 〔链接〕 〔链接〕 〔机器〕');
  }
});

test('C04 · SSH remotes, mailto and authenticated URLs are never cut in half', () => {
  const https = 'https://git.internal/dev/repo';
  const input = ['git@git.internal:dev/repo.git', 'git@github.com:org/repo', https,
    'https://user:pass@git.internal/repo', 'mailto:someone@example.test'].join('\n');
  for (const purpose of ['markdown', 'external'] as const) {
    const result = content.sanitize(input, { purpose });
    assert.deepEqual(result.text.split('\n'), ['〔链接〕', '〔链接〕', purpose === 'markdown' ? https : '〔链接〕',
      '〔凭据〕', '〔身份〕']);
    assert.equal(content.sanitize('[contact](mailto:someone@example.test)', { purpose }).text, '[contact](〔身份〕)');
    assert.equal(content.sanitize(result.text, { purpose }).text, result.text);
  }
});

test('path scope is bounded, private shares hide project clues, custom choices cannot disable credentials', () => {
  const input = [
    'D:\\Orchid\\src\\file.ts:4', 'd:/orchid/a.ts', 'D:/OrchidElse/miss.txt', 'D:/Orchid/../outside.txt',
    'C:\\Users\\someone\\hidden', '/home/pat/code', 'someone@example.test', 'member_id=private99',
    'thread_id=secretid', 'codex://threads/do-not-share', 'Orchid orchid-next abab0123',
    'git@repo.corp:team/repo.git https://git.internal/dev/repo server.lan DESKTOP-X123',
  ].join('\n');
  const local = content.sanitize(input, { purpose: 'project' }, facts).text;
  assert.match(local, /D:\\Orchid\\src\\file.ts:4/);
  assert.doesNotMatch(local, /outside|OrchidElse|someone|pat|private99|secretid|do-not-share/);
  const markdown = content.sanitize(input, { purpose: 'markdown' }, facts).text;
  assert.match(markdown, /\.\/src\/file.ts:4/);
  assert.doesNotMatch(markdown, /[a-zA-Z]:[\\/](?!\/)|hidden/);
  const external = content.sanitize(input, { purpose: 'external' }, facts).text;
  assert.doesNotMatch(external, /orchid|abab0123|server|repo|DESKTOP|file\.ts|internal|team/i);
  const chosen = content.sanitize(input, custom, facts).text;
  assert.match(chosen, /someone@example.test/);
  assert.match(chosen, /Orchid\\src/);
});

test('code is preserved verbatim with language, indentation, long lines and newlines', () => {
  const code = '```ts\n  const x = "' + 'x'.repeat(58000) + '";\n\n  console.log(x);\n```';
  const turn = { key: 'internal', user: '请核对', assistant: code, attachments: ['D:/a/photo.png', '', 'data:image/png;base64,MTIz'] };
  const before = structuredClone(turn);
  const result = content.sanitize(content.markdown([turn], [4]), { purpose: 'markdown' }).text;
  assert.ok(result.includes(code));
  assert.match(result, /第 4 轮[\s\S]*photo\.png[\s\S]*名称缺失/);
  assert.doesNotMatch(result, /internal|D:|base64|MTIz/);
  assert.deepEqual(turn, before);
  assert.throws(() => content.markdown([], []));
});

test('five sections retain evidence and flag unverified fields, with no invented git results', () => {
  const value = content.draft('## 目标与约束\n不重启\n## 接续\n用户验收', facts);
  for (const text of [value, content.instruction('只整理测试')])
    assert.deepEqual(text.match(/^## .+/gm), ['## 目标与约束', '## 工作进度', '## 项目现场', '## 验证与风险', '## 接续']);
  assert.match(value, /不重启/);
  assert.match(value, /未提交文件（归属待核实）ui.ts/);
  assert.match(value, /验证与风险\n\n待核实/);
  assert.doesNotMatch(content.draft('未核实', { branch: 'old-branch' }), /old-branch/);
  assert.match(content.instruction(), /不要继续执行任务、调用工具/);
});

test('newest-first index deduplicates page overlap and rejects rollback, holes, repeated cursor and conflicting keys', async () => {
  const page = { snapshot: 'v2', total: 3, entries: [{ key: 'c', position: 3 }, { key: 'b', position: 2 }], next: 'p' };
  const last = { ...page, entries: [{ key: 'b', position: 2 }, { key: 'a', position: 1 }], next: null };
  assert.deepEqual(await listVisibleTurns(async cursor => cursor ? last : page), { snapshot: 'v2', keys: ['a', 'b', 'c'] });
  for (const bad of [{ ...last, snapshot: 'v1' }, { ...last, total: 4 }, { ...last, entries: [] },
    { ...last, next: 'p' }, { ...last, entries: [{ key: 'c', position: 1 }] },
    { ...last, entries: [{ key: 'a', position: 2 }] }])
    await assert.rejects(listVisibleTurns(async cursor => cursor ? bad : page));
});

test('manual factory works without imports, approvals are versioned and a cancelled save never claims success', async () => {
  const create = runInNewContext(sessionHandoffFactorySource(), { AbortController }) as typeof createSessionHandoff;
  const s = create();
  assert.equal(s.state().canGenerate, false);
  assert.equal(s.state().canExecute, false);
  s.requirements('token=MOCK_RAW');
  s.showInstruction();
  assert.doesNotMatch(s.state().prompt, /MOCK_RAW/);
  s.importDraft('只有原会话回复');
  const draft = s.state().text;
  s.switchTo('exportChat');
  s.addTurn('first', 'one');
  s.addTurn('second', 'two');
  s.select([]);
  await s.exportMarkdown();
  assert.equal(s.state().text, '');
  s.select([2]);
  await s.exportMarkdown();
  assert.match(s.state().text, /second/);
  assert.doesNotMatch(s.state().text, /first/);
  const rev = s.state().revision;
  let outputs = 0;
  await s.output(rev, 'copy', async () => { outputs++; return 'done'; });
  assert.equal(outputs, 0);
  s.review(rev, true);
  await s.output(rev, 'save', async () => { outputs++; return 'cancelled'; });
  assert.equal(outputs, 1);
  assert.match(s.state().status, /已取消/);
  s.edit('new secret=MOCK_LATER');
  assert.doesNotMatch(s.state().text, /MOCK_LATER/);
  s.purpose(custom);
  assert.doesNotMatch(s.state().text, /MOCK_LATER|second/);
  await s.output(rev, 'copy', async () => { outputs++; return 'done'; });
  assert.equal(outputs, 1);
  s.switchTo('handoff');
  assert.equal(s.state().text, draft);
  s.configure({ enabled: true, handoff: false, exportChat: true });
  assert.equal(s.state().mode, 'exportChat');
  s.configure({ enabled: true, handoff: true, exportChat: false });
  assert.equal(s.state().text, '');
  assert.equal(s.state().count, 0);
  s.invalidate();
  assert.equal(s.state().closed, true);
});

test('quoted credentials, protocol-relative URLs, embedded keys and private filenames are filtered even in custom mode', () => {
  const risky = [
    'api_key=`MOCK_a`', 'TEST_SECRET="MOCK_b unfinished', '//user:MOCK_c@host/service', '?key=MOCK_d',
    '密码："two words MOCK_e"', 'session=MOCK_f', 'aws_secret_access_key=MOCK_g', 'ghp_MOCK_x.txt',
  ].join('\n');
  assert.doesNotMatch(content.sanitize(risky, custom).text, /MOCK/);
  const quoted = '"D:\\Orchid\\a b.ts" "C:\\Users\\Some User\\private.ts"';
  assert.equal(content.sanitize(quoted, { purpose: 'markdown' }, facts).text, '"./a b.ts" "〔路径〕"');
  assert.equal(content.sanitize('count = x / y', { purpose: 'markdown' }).text, 'count = x / y');
});

test('both flags off is inert. A draft edit invalidates acceptance before a change in purpose', async () => {
  const off = createSessionHandoff(undefined, { enabled: true, handoff: false, exportChat: false });
  assert.equal(off.state().closed, true);
  const s = createSessionHandoff();
  s.importDraft('temporary');
  const rev = s.state().revision;
  s.review(rev, true);
  s.stageEdit('new content token=MOCK');
  await s.output(rev, 'copy', async () => assert.fail('stale approval'));
  s.purpose({ purpose: 'external' });
  assert.doesNotMatch(s.state().text, /MOCK|temporary/);
  assert.match(s.state().text, /new content/);
  assert.equal(s.state().reviewed, false);
});
