import assert from 'node:assert/strict';
import { chmod, link, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { disableStatusline, enableStatusline, inspectStatusline } from '../../scripts/statusline/configure.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function isolated(t: TestContext) {
  const root = await tempdir(t), home = join(root, '临时 home');
  const prior = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (prior === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prior;
  });
  return { root, home, file: join(home, 'config.toml') };
}

// Codex CLI 0.180.0 creates the parent TUI table inside our registration on first launch.
const detection = '\n[tui]\nscreen_reader_detection_done = true\n';

test('first TUI launch preserves screen reader detection and round-trips the original provider', async t => {
  const { root, home, file } = await isolated(t);
  await mkdir(home, { mode: 0o700 });
  for (const nl of ['\n', '\r\n']) {
    const inserted = detection.replaceAll('\n', nl);
    const tail = ['[features]', 'shell_tool = true', ''].join(nl);
    for (const custom of [false, true]) {
      const original = ['model = "example"', ...(custom ? [
        '[tui.status_line_provider]', 'server = "mine"  # 用户配置', 'tool = "preferred"  ',
      ] : []), ''].join(nl);
      await writeFile(file, original, { mode: 0o600 });
      assert.equal((await enableStatusline(root, custom)).state, 'registered');
      const managed = await readFile(file, 'utf8');
      const updated = managed.replace(/^\[tui\.status_line_provider\]/m, inserted + '$&') + tail;
      assert(updated.includes('"serve"]' + nl + inserted + '[tui.status_line_provider]'));
      await writeFile(file, updated);
      const status = await inspectStatusline(root);
      assert.equal(status.state, 'registered');
      assert.equal(status.managed, true);
      assert.deepEqual(await enableStatusline(root), status);
      assert.equal(await readFile(file, 'utf8'), updated);
      assert.equal((await disableStatusline(root)).state, custom ? 'custom' : 'available');
      assert.equal(await readFile(file, 'utf8'), original + inserted + tail);
    }
  }
});

test('screen reader detection never authorizes an edited registration or duplicate TUI table', async t => {
  const { root, home, file } = await isolated(t);
  await mkdir(home, { mode: 0o700 });
  assert.equal((await enableStatusline(root)).state, 'registered');
  const managed = await readFile(file, 'utf8');
  const updated = managed.replace('[tui.status_line_provider]', detection + '[tui.status_line_provider]');
  for (const changed of [
    updated.replace(/^command = .+$/m, 'command = "other"'),
    updated.replace('"serve"]', '"other"]'),
    updated.replace('tool = "powertools_statusline"', 'tool = "other"'),
    updated.replace(detection, detection + 'unknown = true\n'),
    updated.replace(detection, detection + '[tui]\n'),
    '[tui]\nanimations = false\n' + updated,
    updated + '[tui]\nanimations = false\n',
  ]) {
    assert.notEqual(changed, updated);
    await writeFile(file, changed);
    assert.equal((await inspectStatusline(root)).state, 'conflict');
    assert.equal((await enableStatusline(root, true)).state, 'conflict');
    assert.equal((await disableStatusline(root)).state, 'conflict');
    assert.equal(await readFile(file, 'utf8'), changed);
  }
});

test('an owner can turn off the feature after registration and still restore their original provider', async t => {
  const { root, home, file } = await isolated(t);
  const original = '[tui.status_line_provider]\nserver = "mine"\ntool = "preferred"\n';
  const policy = '[features]\ntui_extensions_statusline = false\n';
  await mkdir(home, { mode: 0o700 });
  await writeFile(file, original, { mode: 0o600 });
  assert.equal((await enableStatusline(root)).state, 'custom');
  assert.equal((await enableStatusline(root, true)).managed, true);
  const updated = await readFile(file, 'utf8') + policy;
  await writeFile(file, updated);
  const status = await inspectStatusline(root);
  assert.equal(status.state, 'blocked');
  assert.equal(status.managed, true);
  assert.equal((await enableStatusline(root, true)).state, 'blocked');
  assert.equal(await readFile(file, 'utf8'), updated);
  assert.equal((await disableStatusline(root)).state, 'blocked');
  assert.equal(await readFile(file, 'utf8'), original + policy);
  assert.equal((await inspectStatusline(root)).managed, undefined);
});

test('registration rejects a linked config without modifying either file', async t => {
  const { root, home, file } = await isolated(t);
  await mkdir(home, { mode: 0o700 });
  const source = join(root, 'other.toml');
  await writeFile(source, '# untouched\n', { mode: 0o600 });
  await link(source, file);
  assert.equal((await enableStatusline(root, true)).state, 'conflict');
  assert.equal(await readFile(file, 'utf8'), '# untouched\n');
  assert.equal((await stat(source)).nlink, 2);
});

test('escaped TOML identifiers cannot hide a policy, an existing provider or a server collision', async t => {
  const { root, home, file } = await isolated(t);
  await mkdir(home, { mode: 0o700 });
  for (const [body, state] of [
    ['[features]\n"tui_extensions_status\\u006cine" = false\n', 'blocked'],
    ['["tui"]\n"status\\U0000005fline" = []\n', 'custom'],
    ['["mcp_servers"."codex\\u005fpowertools"]\ncommand = "other"\n', 'conflict'],
  ] as const) {
    await writeFile(file, body, { mode: 0o600 });
    assert.equal((await enableStatusline(root)).state, state);
    assert.equal(await readFile(file, 'utf8'), body);
  }
  const unrelated = '"tui.status_line_provider" = "unrelated"\n';
  await writeFile(file, unrelated);
  assert.equal((await enableStatusline(root)).state, 'registered');
  assert.equal((await disableStatusline(root)).state, 'available');
  assert.equal(await readFile(file, 'utf8'), unrelated);
});

test('Linux registration creates private files and refuses unsafe permissions or aliases',
  { skip: process.platform !== 'linux' }, async t => {
    const { root, home, file } = await isolated(t);
    assert.equal((await inspectStatusline(root)).state, 'available');
    await assert.rejects(stat(home), { code: 'ENOENT' });
    assert.equal((await enableStatusline(root)).state, 'registered');
    assert.equal((await stat(home)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const registered = await readFile(file, 'utf8');
    for (const mode of [0o400, 0o620]) {
      await chmod(file, mode);
      assert.equal((await disableStatusline(root)).state, 'conflict');
      assert.equal(await readFile(file, 'utf8'), registered);
    }
    await chmod(file, 0o600);
    await chmod(home, 0o770);
    assert.equal((await disableStatusline(root)).state, 'conflict');
    await chmod(home, 0o700);
    const other = join(root, 'other');
    await mkdir(other, { mode: 0o700 });
    await symlink(file, join(other, 'config.toml'));
    process.env.CODEX_HOME = other;
    assert.equal((await disableStatusline(root)).state, 'conflict');
    assert.equal(await readFile(file, 'utf8'), registered);
    process.env.CODEX_HOME = '/mnt/hgfs/Robot/not-an-account';
    assert.equal((await inspectStatusline(root)).state, 'conflict');
    const savedHome = process.env.HOME;
    t.after(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    });
    process.env.HOME = root;
    process.env.CODEX_HOME = '';
    assert.equal((await inspectStatusline(root)).state, 'conflict');
  });
