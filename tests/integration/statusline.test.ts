import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { gitAt, makeRepo } from '../fixtures/git-fixtures.ts';
import { Workspace } from '../../scripts/statusline/workspace.ts';
import { gitCapability } from '../../scripts/cli/git.ts';
import { footer, provider } from '../../scripts/statusline/provider.ts';
import { disableStatusline, enableStatusline, inspectStatusline } from '../../scripts/statusline/index.ts';

async function until(read: () => Promise<unknown>, expected: unknown) {
  const deadline = Date.now() + 5000;
  while (true) {
    const observed = await read();
    try { assert.deepEqual(observed, expected); return; }
    catch (error) { if (Date.now() >= deadline) throw error; }
    await wait(60);
  }
}

test('footer follows external changes without checkout of the source project, clears stale roots and respects worktrees', async t => {
  const dir = await tempdir(t), first = join(dir, 'repo'), other = join(dir, 'linked');
  const command = await makeRepo(first, other);
  const source = new Workspace(), secondary = new Workspace();
  t.after(() => { source.close(); secondary.close(); });
  const head = () => source.read('A', first);
  if (process.platform === 'linux' && await gitCapability() === 'branch-only') {
    await until(head, { kind: 'branch', name: 'main' });
    await until(() => secondary.read('B', other), { kind: 'branch', name: 'occupied' });
    await mkdir(join(first, 'inner'));
    await writeFile(join(first, 'inner', 'one'), 'new');
    command('switch', 'feature/search');
    await until(head, { kind: 'branch', name: 'feature/search' });
    assert.deepEqual(await source.read('C', join(first, 'inner')), { kind: 'branch', name: 'feature/search' });
    command('switch', '--detach');
    assert.deepEqual(await source.read('C', first), { kind: 'unknown' });
    assert.equal(await source.read('D', dir), null);
    assert.deepEqual(await source.read('E', join(dir, 'missing')), { kind: 'unknown' });
    return;
  }
  await until(head, { kind: 'branch', name: 'main', changed: 0 });
  await until(() => secondary.read('B', other), { kind: 'branch', name: 'occupied', changed: 0 });
  await writeFile(join(first, 'base.txt'), 'changed');
  await until(head, { kind: 'branch', name: 'main', changed: 1 });
  command('add', 'base.txt');
  await writeFile(join(first, 'base.txt'), 'changed again');
  await mkdir(join(first, 'inner'));
  await writeFile(join(first, 'inner', 'one'), 'new');
  await writeFile(join(first, 'inner', 'two'), 'new');
  await writeFile(join(first, 'ignored.txt'), 'ignored');
  // Git's normal status groups the two untracked files into one directory.
  await until(head, { kind: 'branch', name: 'main', changed: 2 });
  command('switch', 'feature/search');
  await until(head, { kind: 'branch', name: 'feature/search', changed: 2 });
  assert.deepEqual(await secondary.read('B', other), { kind: 'branch', name: 'occupied', changed: 0 });
  assert.deepEqual(await source.read('C', join(first, 'inner')), { kind: 'branch', name: 'feature/search', changed: 2 });
  command('switch', '--detach');
  assert.deepEqual(await source.read('C', first), { kind: 'detached', oid: command('rev-parse', 'HEAD').slice(0, 8) });
  assert.equal(await source.read('D', dir), null);
  assert.deepEqual(await source.read('E', join(dir, 'missing')), { kind: 'unknown' });
});

test('new repositories, slow/unsafe filters and unavailable Git status never synthesize a clean workspace', async t => {
  const root = await tempdir(t), workspace = new Workspace();
  t.after(() => workspace.close());
  gitAt(root, 'init', '--initial-branch=sample');
  const legacy = process.platform === 'linux' && await gitCapability() === 'branch-only';
  assert.deepEqual(await workspace.read('a', root), legacy ? { kind: 'branch', name: 'sample' } :
    { kind: 'branch', name: 'sample', changed: 0 });
  gitAt(root, 'config', '--local', 'filter.custom.clean', 'never-invoke');
  assert.deepEqual(await workspace.read('b', root), { kind: 'branch', name: 'sample' });
});

const stateKey = 'com.openai/codex-statusline-state';
const rpc = (method: string, params: object = {}) => ({ jsonrpc: '2.0', id: 12, method, params });
const read = (input: object) => rpc('resources/read', { uri: footer, _meta: { [stateKey]: input } });
test('only a first TUI read asks for an update, hint appears in the display only, missing state clears it', async t => {
  const root = await tempdir(t);
  let count = 0;
  const service = provider(root, async () => { count++; return '测试更新提醒'; });
  t.after(() => service.close());
  const display = { thread: { id: 'abc', usage: { context: { used_percentage: 0 } } }, app: { display_mode: 'standard' } };
  await service.dispatch(rpc('tools/list'));
  await service.dispatch(read({ ...display, app: { display_mode: 'raw' } }));
  await service.dispatch(rpc('resources/read', { uri: 'ui://other', _meta: { [stateKey]: display } }));
  assert.equal(count, 0);
  await service.dispatch(read(display));
  const response = await service.dispatch(read(display));
  assert.equal(count, 1);
  assert.match(JSON.stringify(response), /测试更新提醒/);
  assert.doesNotMatch(JSON.stringify(response), /additionalContext|systemMessage/);
  assert.match(JSON.stringify(await service.dispatch(read({}))), /"text":"null"/);
});

test('MCP and CLI always use the standard footer and leave obsolete preferences untouched', async t => {
  const root = await tempdir(t);
  const request = [rpc('initialize', { protocolVersion: '2025-06-18' }), { method: 'notifications/initialized' },
    rpc('tools/list'), read({ thread: { id: 'thread', model: { display_name: 'test-model' },
      usage: { total: { output_tokens: 42, total_input_tokens: 100 } } }, app: { display_mode: 'raw' } })];
  const run = (args: string[]) => {
    const script = 'import {statusline} from "./scripts/statusline/index.ts"; process.exitCode = await statusline(' +
      JSON.stringify(args) + ', ' + JSON.stringify(root) + ')';
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      input: request.map(item => JSON.stringify(item)).join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 10000,
      env: { ...process.env, CODEX_HOME: root, COLUMNS: '140' },
    });
  };
  const result = run(['serve']);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(out.length, 3);
  assert.equal(out[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(out[1].result.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'statusline', resourceUri: footer }]);
  const resource = out[2].result.contents[0];
  assert.equal(resource.mimeType, 'application/json');
  assert.equal(resource.uri, footer);
  assert.match(resource.text, /test-model/);
  assert.match(resource.text, /输出 42/);
  assert.doesNotMatch(resource.text, /输入|缓存读取/);
  await mkdir(join(root, '.runtime'));
  const legacy = join(root, '.runtime', 'cli-density');
  for (const old of ['compact', 'detail']) {
    await writeFile(legacy, old);
    assert.equal(run(['serve']).stdout, result.stdout);
    assert.equal(JSON.parse(run(['status', '--json']).stdout).data.mode, 'standard');
    assert.equal(run(['mode', old]).status, 2);
    assert.equal(JSON.parse(run(['mode', '--json']).stdout).data.mode, 'standard');
    assert.equal(run(['mode', 'standard']).status, 0);
    assert.equal(await readFile(legacy, 'utf8'), old);
  }
  assert.equal(run(['mode', 'wrong']).status, 2);
});

test('isolated home only, idempotent registration, choice restore, owner protection and edit conflict', async t => {
  const dir = await tempdir(t), home = join(dir, 'fake home'), root = join(dir, 'install');
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; });
  const file = join(home, 'config.toml');
  const original = '[tui]\nstatus_line_provider = { server = "old", tool = "foo" }\n';
  await mkdir(home, { mode: 0o700 });
  await writeFile(file, original, { mode: 0o600 });
  assert.equal((await inspectStatusline(root)).state, 'custom');
  assert.equal((await enableStatusline(root)).state, 'custom');
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal((await enableStatusline(root, true)).state, 'registered');
  const installed = await readFile(file, 'utf8');
  assert.equal((await enableStatusline(root)).state, 'registered');
  assert.equal(await readFile(file, 'utf8'), installed);
  assert.equal((await disableStatusline(join(dir, 'other'))).state, 'conflict');
  assert.equal((await disableStatusline(root)).state, 'custom');
  assert.equal(await readFile(file, 'utf8'), original);
  const edited = installed.replace('tool = "powertools_statusline"', 'tool = "other"');
  await writeFile(file, edited);
  assert.equal((await disableStatusline(root)).state, 'conflict');
  assert.equal(await readFile(file, 'utf8'), edited);
});
