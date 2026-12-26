import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { footer } from '../../scripts/statusline/provider.ts';

test('installed CLI entry routes only MCP frames, startup hint stays inside the UI tree and uses an offline fixture', async t => {
  const temp = await tempdir(t), root = join(temp, 'test install'), home = join(temp, 'codex home');
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const workspace = join(temp, 'synthetic repo');
  const git = await makeRepo(workspace);
  git('switch', '-c', 'feature/robot-arm/calibrate-left-joint');
  await mkdir(home, { mode: 0o700 });
  // Copy only runtime files. A fixture replaces fetch in the isolated entry
  // and is inherited by its child checking for updates. No account is used.
  const files = [
    'scripts/codex-pt.ts', 'scripts/statusline', 'scripts/installer', 'scripts/cli',
    'scripts/local-release-store.ts', 'scripts/watch-branch.ts', 'src/backend/maintenance',
    'src/backend/quota/quota-model.ts', 'src/backend/session/session-activity.ts', 'src/adapters/git/git-executable.ts',
  ];
  if (process.platform === 'win32') files.push('codex-pt.cmd');
  for (const path of files) await cp(join(source, path), join(root, path), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module","version":"0.1.0"}');
  const mock = join(temp, 'offline.mjs');
  await writeFile(mock, [
    "import {appendFileSync} from 'node:fs';",
    "const record = new URL('calls.log', import.meta.url);",
    "globalThis.fetch = async url => {",
    "  const asset='powertools-win32-x64.zip', manifest='powertools-win32-x64.json';",
    "  if (String(url).includes('/releases?')) {",
    "    appendFileSync(record, 'L');",
    "    return Response.json([{tag_name:'v0.5.2',prerelease:false,draft:false,assets:[{name:asset},{name:manifest}]}]);",
    "  }",
    "  if (String(url).includes('/releases/latest/download/')) return Response.redirect(String(url).replace('/latest/download/','/download/v0.5.2/'));",
    "  if (String(url).endsWith(manifest)) {",
    "    appendFileSync(record, 'M');",
    "    return Response.json({schemaVersion:1,version:'0.5.2',channel:'main',commit:'a'.repeat(40),platform:'win32',",
    "      arch:'x64',sha256:'b'.repeat(64),size:100,asset,components:['desktop','cli'],notes:'test'});",
    "  }",
    "  appendFileSync(record, 'X'); throw new Error('Offline only');",
    "};",
  ].join('\n'));
  const env = { ...process.env, CODEX_HOME: home, COLUMNS: '48', NODE_OPTIONS: '--import=' + pathToFileURL(mock).href };
  const entry = join(root, 'scripts', 'codex-pt.ts');
  // The .cmd launcher is also used on Windows. Its --json output must be
  // exactly one document, never a banner or update warning.
  const windows = process.platform === 'win32';
  const status = spawnSync(windows ? process.env.ComSpec! : process.execPath,
    windows ? ['/d', '/c', 'codex-pt.cmd statusline status --json'] : [entry, 'statusline', 'status', '--json'],
    { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 12000 });
  assert.equal(status.status, 0, status.stderr);
  const summary = JSON.parse(status.stdout);
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.state, 'ready');
  assert.equal(summary.data.registration, 'available');
  const configure = (action: string) => {
    const output = spawnSync(process.execPath, [entry, 'statusline', action, '--json'],
      { cwd: workspace, env, windowsHide: true, encoding: 'utf8', timeout: 12000 });
    assert.equal(output.status, 0, output.stderr || output.stdout);
    return JSON.parse(output.stdout).data.registration;
  };
  assert.equal(configure('enable'), 'registered');
  const config = join(home, 'config.toml');
  const registered = await readFile(config, 'utf8');
  const command = JSON.parse(/^command = (.*)$/m.exec(registered)![1]!);
  const args = JSON.parse(/^args = (.*)$/m.exec(registered)![1]!);
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [entry, 'statusline', 'serve']);
  // Start the exact registered MCP command from an unrelated working directory.
  const child = spawn(command, args, {
    cwd: workspace, env, windowsHide: true, stdio: 'pipe', timeout: 25000,
  });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode == null) child.kill(); await exit; });
  const lines = createInterface({ input: child.stdout, terminal: false });
  const stream = lines[Symbol.asyncIterator]();
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  let id = 0;
  const send = async (method: string, params: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const next = await stream.next();
    assert.equal(next.done, false, errors);
    const response = JSON.parse(next.value);
    assert.equal(response.id, id);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.error, undefined);
    return response.result;
  };
  await send('initialize', { protocolVersion: '2025-06-18' });
  const tools = await send('tools/list', {});
  assert.equal(tools.tools[0]._meta['openai/ui'].entrypoints[0].resourceUri, footer);
  assert(registered.includes('[mcp_servers.codex_powertools]'));
  assert(registered.includes('server = "codex_powertools"'));
  assert(registered.includes('tool = ' + JSON.stringify(tools.tools[0].name)));
  const calls = join(temp, 'calls.log');
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
  const read = async () => {
    const meta = { app: { display_mode: 'standard' },
      account: { rate_limits: [{ limit_id: 'codex', primary_limit: { window_minutes: 300, used_percent: 19 } }] },
      thread: { id: 'fake', workspace: { cwd: workspace },
      model: { display_name: 'synthetic' }, usage: { context: { used_percentage: 40 } } } };
    const result = await send('resources/read', { uri: footer, _meta: { 'com.openai/codex-statusline-state': meta } });
    assert.equal(result.contents.length, 1);
    const resource = result.contents[0];
    assert.equal(resource.mimeType, 'application/json');
    return JSON.stringify(JSON.parse(resource.text));
  };
  let tree = await read();
  if (process.platform === 'linux') {
    assert.doesNotMatch(tree, /v0\.5\.2/);
  } else {
    const until = Date.now() + 7000;
    while (!tree.includes('v0.5.2') && Date.now() < until) { await wait(100); tree = await read(); }
    assert.equal(tree.match(/v0\.5\.2/g)?.length, 1, tree);
  }
  assert.match(tree, /featu.*….*joint/);
  assert.match(tree, /5h 余 81%/);
  assert.doesNotMatch(tree, /synthetic|additionalContext/);
  const switched = await send('resources/read', { uri: footer, _meta: {
    'com.openai/codex-statusline-state': { thread: { id: 'other' }, app: { display_mode: 'standard' } },
  } });
  assert.match(switched.contents[0].text, /上下文 —/);
  assert.doesNotMatch(switched.contents[0].text, /joint|40%|5h 余|tok\/s/);
  assert.match(await read(), /featu.*….*joint/);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
  assert.equal((await stream.next()).done, true);
  assert.equal(errors, '');
  if (process.platform === 'linux') await assert.rejects(readFile(calls), { code: 'ENOENT' });
  else assert.equal(await readFile(calls, 'utf8'), 'M'); // Only the stable manifest, no REST listing or package.
  assert.equal(configure('disable'), 'available');
  assert.equal(await readFile(config, 'utf8'), '');
});
