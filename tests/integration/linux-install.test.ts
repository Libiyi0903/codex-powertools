import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSetup } from '../../scripts/installer/setup.ts';
import { linuxLauncher } from '../../scripts/installer/linux-cli.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const project = fileURLToPath(new URL('../../', import.meta.url));
const linux = process.platform === 'linux';
const installer = new URL('../../scripts/installer/linux-cli.ts', import.meta.url).href;
const parser = new URL('../../scripts/installer/setup.ts', import.meta.url).href;

// Exercise the filesystem transaction on Windows too. Only the native test
// at the end covers /bin/sh, actual Linux permissions and the public entry.
async function fixture(t: TestContext) {
  const home = await tempdir(t);
  const root = join(home, "source '$HOME' 中文");
  const codex = join(home, 'codex home');
  const config = join(codex, 'config.toml');
  const shim = join(home, '.local', 'bin', 'codex-pt');
  const state = join(home, 'state', 'codex-powertools');
  const receipt = join(state, 'linux-cli.json');
  const fake = join(home, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  for (const dir of [join(root, 'scripts'), codex, dirname(fake)]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'install.sh'), '# fixture\n');
  await writeFile(join(root, 'scripts', 'codex-pt.ts'), '// placeholder\n');
  await writeFile(fake, 'throw new Error("must not execute the account CLI");', { mode: 0o700 });
  await writeFile(join(dirname(fake), '..', 'package.json'), '{"name":"@openai/codex","bin":{"codex":"bin/codex.js"}}', { mode: 0o600 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex, POWERTOOLS_CLI_PATH: fake,
    XDG_STATE_HOME: dirname(state), POWERTOOLS_GIT_PATH: join(home, 'missing', 'git') };
  function run(args: string[], expected = 0, extra: NodeJS.ProcessEnv = {}) {
    const script = [
      'import {homedir} from "node:os";',
      'import {linuxSetup} from ' + JSON.stringify(installer) + ';',
      'import {parseSetup} from ' + JSON.stringify(parser) + ';',
      'if (homedir() !== process.env.HOME) throw new Error("unisolated home");',
      'const [root, command, ...args] = process.argv.slice(1);',
      'process.exitCode = await linuxSetup(root,command,parseSetup(args));',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root, ...args],
      { env: { ...env, ...extra }, cwd: home, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  return { root, home, config, shim, receipt, state, run, env };
}

test('Linux source CLI uses the shared parser and refuses Windows or unsupported component options', async t => {
  for (const args of [['--cli','--cli'], ['--plan','--apply'], ['--no-statusline','--replace-statusline'],
    ['--target','/tmp'], ['--archive','pkg','--release','dev']]) assert.equal(parseSetup(args), null);
  const { run, shim, state } = await fixture(t);
  for (const args of [[], ['--desktop'], ['--desktop','--cli'], ['--cli','--add-to-path'],
    ['--cli','--archive','win.zip'], ['--cli','--release','dev']]) run(['install', ...args, '--apply'], 2);
  assert(!existsSync(shim) && !existsSync(state));
});

test('source install is opt-in, idempotent, pins the executable and restores only the original home', async t => {
  const { root, config, shim, state, receipt, run, home } = await fixture(t);
  const plan = run(['install','--cli']);
  assert.match(plan, /mcp_servers\.codex_powertools.*tui\.status_line_provider/);
  assert(!existsSync(shim) && !existsSync(config) && !existsSync(state));
  run(['install','--cli','--apply']);
  const registered = await readFile(config, 'utf8');
  assert(registered.includes(JSON.stringify(join(root, 'scripts', 'codex-pt.ts'))));
  const launcher = await readFile(shim, 'utf8');
  assert.equal(launcher, linuxLauncher(root, process.execPath));
  assert(launcher.includes("'\\''$HOME'\\''"));
  assert(launcher.endsWith(' "$@"\n'));
  const before = statSync(shim).ino;
  run(['install','--cli','--apply']);
  assert.equal(statSync(shim).ino, before);
  assert.equal(await readFile(config, 'utf8'), registered);
  assert.equal(JSON.parse(await readFile(receipt, 'utf8')).footer, config);
  run(['uninstall','--apply'], 3, { CODEX_HOME: join(home,'another') });
  run(['uninstall','--plan']);
  assert.equal(await readFile(config, 'utf8'), registered);
  run(['uninstall','--apply']);
  assert.equal(await readFile(config, 'utf8'), '');
  assert(!existsSync(shim) && !existsSync(receipt));
  assert(existsSync(join(root,'install.sh')) && !existsSync(join(root,'.runtime')));
});

test('custom footer requires explicit opt-in, rollback restores bytes, and unknown or edited files survive', async t => {
  const { config, shim, run, receipt } = await fixture(t);
  const prior = '[tui.status_line_provider]\nserver = "mine"\ntool = "preferred"';
  await writeFile(config, prior, { mode: 0o600 });
  await mkdir(dirname(shim), { recursive: true, mode: 0o700 });
  await writeFile(shim, 'personal', { mode: 0o700 });
  run(['install','--cli','--apply'], 3);
  assert.equal(await readFile(shim, 'utf8'), 'personal');
  assert(!existsSync(receipt));
  const another = await fixture(t);
  await writeFile(another.config, prior, { mode: 0o600 });
  another.run(['install','--cli','--apply']);
  assert.equal(await readFile(another.config, 'utf8'), prior);
  another.run(['install','--cli','--apply','--replace-statusline']);
  const registered = await readFile(another.config, 'utf8');
  assert.match(registered, /codex-powertools previous/);
  const saved = await readFile(another.shim, 'utf8');
  await writeFile(another.shim, '# user edits');
  another.run(['uninstall','--apply'], 3);
  assert.equal(await readFile(another.config, 'utf8'), registered);
  assert.equal(await readFile(another.shim, 'utf8'), '# user edits');
  await writeFile(another.shim, saved);
  await writeFile(another.config, registered.replace('powertools_statusline', 'mine'));
  another.run(['uninstall','--apply'], 3);
  assert(existsSync(another.shim) && existsSync(another.receipt));
  await writeFile(another.config, registered);
  another.run(['uninstall','--apply']);
  assert.equal(await readFile(another.config, 'utf8'), prior);
});

test('no CLI, opt-out, policy and concurrent install keep the config untouched', async t => {
  const { config, state, run, home, shim } = await fixture(t);
  run(['install','--cli','--apply'], 0, { POWERTOOLS_CLI_PATH: join(home, 'missing') });
  assert(!existsSync(config));
  run(['install','--cli','--no-statusline','--apply']);
  assert(!existsSync(config));
  const policy = '[features]\ntui_extensions_statusline = false\n';
  await writeFile(config, policy, { mode: 0o600 });
  run(['install','--cli','--apply','--replace-statusline']);
  assert.equal(await readFile(config, 'utf8'), policy);
  await mkdir(join(state, 'cli-install.lock'));
  run(['uninstall','--apply'], 3);
  assert(existsSync(shim) && existsSync(join(state,'cli-install.lock')));
});

test('conflicts and an explicitly empty CODEX_HOME never redirect installation to a daily profile', async t => {
  const { config, shim, receipt, run } = await fixture(t);
  run(['install','--cli','--apply'], 3, { CODEX_HOME: '' });
  const original = '[mcp_servers.codex_powertools]\ncommand = "another"\n';
  await writeFile(config, original, { mode: 0o600 });
  run(['install','--cli','--apply','--replace-statusline'], 3);
  assert(!existsSync(shim) && !existsSync(receipt));
  run(['install','--cli','--apply','--no-statusline']);
  run(['uninstall','--apply']);
  assert.equal(await readFile(config, 'utf8'), original);
});

test('native Ubuntu source entry, permissions, MCP and uninstall run without a Windows runtime or network',
  { skip: !linux || process.getuid?.() === 0 }, async t => {
    const { root, home, config, shim, receipt, env } = await fixture(t);
    for (const part of ['src','scripts','package.json','install.sh']) {
      await cp(join(project,part), join(root,part), {recursive:true});
    }
    const win = join(root,'.runtime','powertools','state.json');
    await mkdir(dirname(win), {recursive:true});
    await writeFile(win, 'not a valid Windows state');
    const guard = join(home, 'offline.mjs');
    await writeFile(guard, 'globalThis.fetch=()=>{process.exitCode=99;throw new Error("unexpected network request")};');
    const call = (cmd: string, args: string[], code = 0) => {
      const result = spawnSync(cmd, args, { env: {...env, NODE_OPTIONS:'--import="' + guard + '"'}, cwd: home,
        encoding:'utf8', timeout:15000 });
      assert.equal(result.status, code, result.stdout + result.stderr);
      return result.stdout;
    };
    const desktop = [join(root,'install.sh'), '--desktop'];
    const menu = join(home, 'data', 'applications', 'chatgpt.desktop');
    Object.assign(env, { XDG_DATA_HOME: join(home, 'data') });
    assert.match(call('/bin/sh',[...desktop,'--status']), /Powertools absent/);
    call('/bin/sh',[...desktop,'--uninstall','--plan']);
    assert(!existsSync(menu) && !existsSync(shim));
    const install = [join(root,'install.sh'), '--cli'];
    call('/bin/sh',[...install,'--plan']);
    assert(!existsSync(shim));
    call('/bin/sh',[...install,'--apply']);
    assert.equal(statSync(shim).mode & 0o777,0o700);
    for (const file of [config,receipt]) assert.equal(statSync(file).mode & 0o777,0o600);
    assert.equal(JSON.parse(call(shim,['doctor','--json'])).data.statusline, 'registered');
    assert.match(call(shim,['--help']), /install\.sh --desktop --help/);
    assert.match(JSON.parse(call(shim,['desktop','start','--json'],3)).reason, /未安装 Powertools 桌面组件/);
    assert.equal(call(shim,['update','--hint']), '');
    assert.equal(JSON.parse(call(shim,['update','--check','--json'],3)).state,'unavailable');
    assert.equal(readFileSync(win,'utf8'), 'not a valid Windows state');
    call(shim,['uninstall','--apply']);
    assert(!existsSync(shim));
    await chmod(dirname(shim),0o777);
    call('/bin/sh',[...install,'--apply'],3);
    await chmod(dirname(shim),0o700);
    await symlink(join(home,'untouched'), shim);
    call('/bin/sh',[...install,'--apply'],3);
    assert(!existsSync(join(home,'untouched')));
  });
