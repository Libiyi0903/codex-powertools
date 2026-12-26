// Invoked only by recovery-check.ps1 on a separate desktop. The controller
// owns a disposable host, two windows in one process, and an inherited pipe.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { guardDesktop } from '../../scripts/desktop-guardian.ts';
import { controls } from '../../scripts/desktop-plugin-host.ts';
import { desktopPipe } from '../../scripts/desktop-pipe.ts';
import { project, releases } from '../../scripts/local-release-store.ts';
import { waitForDesktop } from '../../scripts/private-pipe-launcher.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { makeSession, threadA } from '../fixtures/metrics-fixtures.ts';

const dir = realpathSync(process.cwd()), id = process.env.PT_RECOVERY_ID;
assert.match(id ?? '', /^[a-f0-9]{32}$/);
assert.equal(basename(dir), 'codex-powertools-recovery-' + id);
assert.equal(readFileSync(join(dir, 'owner.txt'), 'utf8'), id);
const profile = join(dir, 'profile'), home = join(dir, 'user', '.codex');
for (const [key, expected] of Object.entries({
  CODEX_ELECTRON_USER_DATA_PATH: profile, CODEX_HOME: home, USERPROFILE: join(dir, 'user'),
  APPDATA: join(dir, 'roaming'), LOCALAPPDATA: join(dir, 'local'), TEMP: join(dir, 'temp'),
})) {
  assert.equal(realpathSync(process.env[key]), expected);
  if (key !== 'USERPROFILE' && key !== 'TEMP') assert.deepEqual(readdirSync(expected), []);
}
const exe = process.env.PT_RECOVERY_EXE, proxy = process.env.HTTP_PROXY;
assert.match(exe, /\\WindowsApps\\OpenAI\.Codex_[\d.]+_\w+__2p2nqsd0c76g0\\app\\ChatGPT\.exe$/i);
assert.match(proxy, /^http:\/\/127\.0\.0\.1:\d+$/);

const result = { stage: 'setup', passed: false };
const root = join(dir, 'copy'), fixtureHome = join(dir, 'fixture-home');
const io = controls(root), builds = releases(root);
const publish = async () => builds.publish(await builds.fingerprint());
let client, pipe, running, hostFailed = false, last;
const alive = () => client.exitCode === null && !client.signalCode && !pipe.signal.aborted && !hostFailed;

async function until(test, timeout = 20000) {
  const end = Date.now() + timeout;
  while (alive() && Date.now() < end) {
    if (existsSync(io.state)) last = JSON.parse(readFileSync(io.state, 'utf8'));
    if (await test()) return;
    await wait(125);
  }
  Object.assign(result, { alive: alive(), hostPhase: last?.phase, hostWindows: last?.summary?.windows,
    releaseNow: last?.release, update: last?.update, counts: last?.summary?.counts });
  assert.fail('Unhealthy or late fixture');
}

// Version-specific test adapter. Only use the shell module already loaded
// by this disposable process. Fail closed when the desktop service changes.
async function openSecondWindow() {
  const sources = [...document.querySelectorAll('script[src],link[rel=modulepreload]')].map(e => e.src || e.href)
    .concat(performance.getEntriesByType('resource').map(e => e.name));
  const bundle = sources.find(s => s?.startsWith(location.origin + '/') && /\/assets\/348410\.[a-f0-9]+\.js$/.test(s));
  if (!bundle) return false;
  const app = (await import(bundle)).__webpack_require__?.('J3me')?.appServices?.desktopApplication;
  if (typeof app?.openInNewWindow !== 'function') return false;
  await app.openInNewWindow({ path: '/' });
  return true;
}

// The unsigned-in shell needs visible history to mount the sidebar on
// subsequent windows. Use the package's CLI over stdio in the new profile.
// No turn is submitted, and no thread outside this scratch project is read.
async function seed() {
  const cli = join(dirname(exe), 'resources', 'codex.exe'), cwd = join(dir, 'work');
  assert.equal(process.env.CODEX_CLI_PATH, cli);
  assert.equal(realpathSync(cli).toLowerCase(), cli.toLowerCase());
  assert.equal(process.env.HTTPS_PROXY, proxy);
  assert.equal(process.env.ALL_PROXY, proxy);
  assert.deepEqual(readdirSync(home), ['config.toml']);
  mkdirSync(cwd);
  mkdirSync(join(cwd, '.git'));
  const threads = new Map();
  async function server(action) {
    result.stage = 'seed CLI';
    assert(!existsSync(join(home, 'auth.json')));
    const child = spawn(cli, ['app-server', '--stdio'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const done = new Promise(resolve => {
      child.once('error', () => resolve(-1));
      child.once('close', resolve);
    });
    const timer = setTimeout(() => child.kill(), 25000);
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let seq = 0, failed = false;
    child.stdin.on('error', () => { failed = true; });
    const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    async function call(method, params) {
      result.stage = 'seed ' + method;
      if (params.threadId) assert(threads.has(params.threadId));
      send({ id: ++seq, method, params });
      for (;;) {
        const { done, value } = await lines.next();
        assert(!done && !failed);
        const msg = JSON.parse(value);
        if (msg.method) {
          assert(msg.id == null && !['turn/started', 'thread/tokenUsage/updated'].includes(msg.method));
          continue;
        }
        assert.equal(msg.id, seq);
        if (msg.error) throw Error(/rollout.*empty/i.test(msg.error.message) ? 'empty' : 'rejected');
        return msg.result;
      }
    }
    try {
      const hello = await call('initialize', { clientInfo: {name: 'recovery_fixture', version: '1.0.0'},
        capabilities: { experimentalApi: true } });
      assert.equal(resolve(hello.codexHome), home);
      send({method: 'initialized', params: {}});
      await action(call);
    } finally {
      child.stdin.end();
      const exit = await done;
      clearTimeout(timer);
      assert(exit === 0 && !failed);
    }
  }
  await server(async call => {
    for (const key of ['A', 'B']) {
      const { thread: t } = await call('thread/start', { cwd, modelProvider: 'offline', permissions: ':read-only',
        ephemeral: false, historyMode: 'legacy' });
      assert.match(t.id, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
      assert(!threads.has(t.id) && t.ephemeral === false && !t.parentThreadId && !t.forkedFromId &&
        !t.attachedToThreadId && !t.turns.length && resolve(t.cwd) === cwd && t.modelProvider === 'offline');
      const threadId = t.id, body = 'Test message ' + key, name = 'Test thread ' + key;
      threads.set(threadId, { body, name });
      await call('thread/inject_items', { threadId, items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: body }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Offline fixture' }] },
      ] });
      for (let i = 0; ; i++) {
        try { await call('thread/name/set', { threadId, name }); break; }
        catch (error) { if (error.message !== 'empty' || i === 3) throw error; await wait(250); }
      }
      await call('thread/unsubscribe', { threadId });
    }
  });

  // Injected items are model context. Mark them visible only in these two
  // newly created histories after the CLI has released the files.
  result.stage = 'seed history';
  const sessions = join(home, 'sessions');
  assert.equal(realpathSync(sessions), sessions);
  for (const [threadId, { body }] of threads) {
    const files = readdirSync(sessions, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile() && file.name.endsWith('-' + threadId + '.jsonl'));
    assert.equal(files.length, 1);
    const path = join(files[0].parentPath, files[0].name);
    assert(path.startsWith(sessions + '\\') && realpathSync(path) === path && lstatSync(path).nlink === 1);
    const rows = readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const meta = rows[0].payload;
    assert(rows[0].type === 'session_meta' && meta.id === threadId && resolve(meta.cwd) === cwd &&
      meta.model_provider === 'offline' && rows.some(r => r.type === 'response_item' && r.payload.role === 'user' &&
        r.payload.content.some(c => c.text === body)));
    if (rows.some(r => r.type === 'event_msg' && r.payload.type === 'user_message')) continue;
    const turn_id = randomUUID(), timestamp = new Date().toISOString();
    appendFileSync(path, [
      {type: 'task_started', turn_id},
      {type: 'user_message', message: body, images: [], local_images: [], text_elements: []},
      {type: 'agent_message', message: 'Offline fixture'},
      {type: 'task_complete', turn_id, last_agent_message: 'Offline fixture'},
    ].map(payload => JSON.stringify({ timestamp, type: 'event_msg', payload }) + '\n').join(''));
  }
  await server(async call => {
    for (const [threadId, { name, body }] of threads) {
      const { thread: t } = await call('thread/read', { threadId, includeTurns: true });
      assert(t.id === threadId && t.name === name && t.modelProvider === 'offline' && resolve(t.cwd) === cwd &&
        t.turns.length === 1 && t.turns[0].status === 'completed' && t.turns[0].items.some(i =>
          i.type === 'userMessage' && i.content.some(c => c.text === body)));
    }
    const list = await call('thread/list', { cwd, modelProviders: ['offline'], limit: 2, useStateDbOnly: false });
    assert.deepEqual(new Set(list.data.map(t => t.id)), new Set(threads.keys()));
  });
  assert(!existsSync(join(home, 'auth.json')));
  result.syntheticThreads = threads.size;
  return threads.keys().next().value;
}

async function test() {
  writeFileSync(join(home, 'config.toml'), [
    'model_provider = "offline"', 'cli_auth_credentials_store = "file"', 'mcp_oauth_credentials_store = "file"',
    'check_for_update_on_startup = false', 'chatgpt_base_url = "' + proxy + '"', '[model_providers.offline]',
    'name = "Test"', 'base_url = "' + proxy + '/v1"', 'wire_api = "responses"', '[analytics]', 'enabled = false',
    '[feedback]', 'enabled = false', '[features]', 'apps = false', 'remote_plugin = false', 'shell_snapshot = false',
  ].join('\n'), { flag: 'wx' });
  const firstId = await seed();
  result.stage = 'seed preferences';
  writeFileSync(join(home, '.codex-global-state.json'), JSON.stringify({ 'electron-persisted-atom-state': {
    'electron:onboarding-projectless-completed': true,
    'composer-prompt-drafts-v2': { ['local:' + firstId]: { prompt: 'test draft', pullRequestChecks: [] } },
  } }), { flag: 'wx' });
  assert.deepEqual(readdirSync(profile), []);
  result.stage = 'publish original';
  mkdirSync((await makeSession(fixtureHome, threadA, 'Offline')).cwd);
  mkdirSync(root);
  cpSync(join(project, 'src'), join(root, 'src'), { recursive: true, filter(path) {
    assert(!lstatSync(path).isSymbolicLink());
    return true;
  } });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  await io.initialize();
  const original = await publish();
  result.release = original.slice(0, 10);

  result.stage = 'resource headroom';
  assert(freemem() >= 4096 * 1024 ** 2);
  result.stage = 'owned process';
  client = spawn(exe, ['--user-data-dir=' + profile, '--remote-debugging-pipe', '--disable-background-networking',
    '--disable-sync', '--disable-quic', '--no-first-run', '--proxy-server=' + proxy, '--host-resolver-rules=MAP * ~NOTFOUND'],
    { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  assert(client.pid);
  result.pid = client.pid;
  execFileSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      "$p=Get-CimInstance Win32_Process -Filter 'ProcessId=" + client.pid + "';" +
      "if(!$p -or $p.ExecutablePath -ne $env:PT_RECOVERY_EXE -or !$p.CommandLine.Contains('--remote-debugging-pipe')" +
      " -or !$p.CommandLine.Contains('--user-data-dir='+$env:CODEX_ELECTRON_USER_DATA_PATH)" +
      " -or $p.CommandLine.Contains('--remote-debugging-port')){exit 2}"],
    { windowsHide: true, timeout: 8500, stdio: 'ignore' });
  pipe = desktopPipe(client.stdio[3], client.stdio[4]);
  await waitForDesktop(pipe, 18000);
  const pages = async () => (await pipe.rpc('Target.getTargets')).targetInfos
    .filter(t => t.type === 'page' && t.url.startsWith('app:') && new URL(t.url).pathname === '/index.html').map(t => t.targetId);
  const attach = async targetId => (await pipe.rpc('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const evaluate = async (session, expression, contextId) => {
    const value = await pipe.rpc('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true, silent: true }, session);
    assert(!value.exceptionDetails);
    return value.result.value;
  };

  result.stage = 'primary draft';
  await until(async () => (await pages()).length > 0);
  const initial = await pages();
  assert.equal(initial.length, 1);
  const a = await attach(initial[0]);
  await until(() => evaluate(a, 'document.readyState==="complete" && !!window.__codexRoot'));
  await wait(1400);
  const { frameTree } = await pipe.rpc('Page.getFrameTree', {}, a);
  const { executionContextId } = await pipe.rpc('Page.createIsolatedWorld',
    { frameId: frameTree.frame.id, worldName: 'PowertoolsRecoveryFixture' }, a);
  const probe = expression => evaluate(a, expression, executionContextId);
  const editor = 'document.querySelector("[data-codex-composer-root] [contenteditable=true]")';
  result.nativeDraft = await probe('!!' + editor);
  if (result.nativeDraft) {
    if (!await probe(editor + '?.textContent==="test draft"')) {
      assert(await probe('(()=>{const e=' + editor + '; if(e.textContent.trim())return false; e.focus(); return e===document.activeElement})()'));
      await pipe.rpc('Input.insertText', { text: 'test draft' }, a);
    }
  } else {
    assert(await probe('(' + fixture + ')(' + JSON.stringify(threadA) + ')'));
  }
  const draft = () => probe(result.nativeDraft ? editor + '?.textContent==="test draft"'
    : 'fixture.editor.textContent==="test draft" && fixture.nativeIntact()');
  const panel = 'document.querySelector("[data-codex-powertools-page]")';
  assert(await draft());
  result.stage = 'initial mount';
  let active = io;
  const args = [io.run];
  running = guardDesktop(client, pipe, root, new URL('./recovery-service.mjs', import.meta.url), args, async phase => {
    if (phase === 'starting') {
      active = controls(root);
      args[0] = active.run;
    }
    await active.record({ phase });
  }).catch(() => { hostFailed = true; });
  const mounted = async release => last?.phase === 'connected' && last.release === release.slice(0, 10) &&
    await probe('!!' + panel) && await draft();
  await until(() => mounted(original));

  result.stage = 'open second window';
  await wait(1800);
  const count = last.summary.windows;
  assert(await evaluate(a, '(' + openSecondWindow + ')()'));
  result.stage = 'second target';
  await until(async () => (await pages()).length === 2);
  const both = await pages();
  assert.equal(both.length, 2);
  assert(both.includes(initial[0]));
  const b = await attach(both.find(target => target !== initial[0]));
  result.stage = 'second document';
  await until(() => evaluate(b, 'document.readyState==="complete" && !!window.__codexRoot'));
  result.stage = 'second host binding';
  await until(() => last?.summary?.windows === count + 1);
  result.stage = 'second plugin mount';
  await until(() => evaluate(b, '!!' + panel));
  assert(await probe('!!(globalThis.originalPanel=' + panel + ')'));
  result.stage = 'close second window';
  await evaluate(b, 'setTimeout(()=>window.close(),10);true');
  const start = Date.now();
  result.stage = 'second target closed';
  await until(async () => (await pages()).length === 1, 6000);
  result.stage = 'second host detached';
  await until(() => last.summary?.windows === count, 6000);
  result.closedMs = Date.now() - start;
  result.stage = 'first window stability';
  do {
    assert(alive() && await mounted(original));
    assert(await probe('originalPanel===' + panel));
    await wait(400);
  } while (Date.now() - start < 15000);
  assert.deepEqual(await pages(), initial);
  result.windowStableMs = Date.now() - start;

  // Only the disposable B copy fails. Arm it AFTER the real host accepts it.
  result.stage = 'worker takeover';
  const entry = join(root, 'src/bootstrap/desktop-plugin-worker.ts');
  assert.equal(realpathSync(entry), entry);
  assert.equal(lstatSync(entry).nlink, 1);
  appendFileSync(entry, '\n// Standalone revision B\n');
  const bad = await publish();
  result.candidate = bad.slice(0, 10);
  await until(() => last?.release === result.candidate);
  result.stage = 'candidate panel';
  await until(() => mounted(bad));
  assert.equal((await builds.initial(true)).request, bad);
  result.stage = 'worker rollback';
  const marker = join(fixtureHome, 'armed');
  writeFileSync(marker, bad, { flag: 'wx' });
  await until(() => existsSync(marker + '.crash'));
  result.stage = 'worker restart rejected';
  await until(() => existsSync(marker + '.blocked'));
  result.stage = 'worker original release restored';
  await until(() => mounted(original));
  assert.equal((await builds.initial(true)).request, original);
  assert.notEqual(await builds.request(), bad);
  assert.deepEqual(await pages(), initial);
  assert(alive() && await draft());
  result.rollback = last.update;
  result.workerFaults = last.recovery?.attempts;
  assert.equal(result.workerFaults, 3);
  assert.equal(last.recovery.result, 'restored');
  assert.equal(await builds.skipAutomaticPublish(bad.slice(0,64)), true);
  result.quarantined = true;
  result.restored = last.release;
  assert.equal(result.rollback, 'rolled-back');
  assert.equal(active.run, io.run);
  result.serviceRestarts = 0;
  for (let i = 1; i <= 3; i++) {
    result.stage = 'service failure ' + i;
    const run = active.run;
    writeFileSync(join(fixtureHome, run), '', { flag: 'wx' });
    if (i === 3) await until(() => last.phase === 'protected');
    else {
      await until(async () => active.run !== run && last.run === active.run && await mounted(original));
      result.serviceRestarts++;
    }
    assert.deepEqual(await pages(), initial);
    assert(alive() && await draft());
  }
  result.stage = 'protected';
  await wait(15000);
  assert.deepEqual(await pages(), initial);
  assert(alive() && await draft());
  result.draftPreserved = result.sameWindow = true;
  assert(!client.stdio[3].destroyed && !client.stdio[4].destroyed);
  result.failures = readFileSync(join(dirname(io.state), 'failures.jsonl'), 'utf8')
    .trim().split('\n').map(row => JSON.parse(row).reason);
  assert.deepEqual(result.failures, ['worker-exit', 'worker-exit', 'worker-exit', 'rollback', 'exit', 'exit', 'exit', 'suspended']);
  assert(!existsSync(join(home, 'auth.json')));
  result.passed = true;
  result.stage = 'complete';
}

// Sacrifice only this disposable client if another workload starts.
const monitor = setInterval(() => {
  result.minimumFreeMiB = Math.min(result.minimumFreeMiB ?? Infinity, Math.floor(freemem() / 2 ** 20));
  if (result.minimumFreeMiB < 3328 && client?.pid && client.exitCode === null && !client.signalCode) {
    result.memoryStop = true;
    client.kill();
  }
}, 500);
try { await test(); }
catch (e) { result.err = e.code ?? e.name; result.line = e.stack?.match(/recovery-check\.mjs:(\d+)/)?.[1]; }
finally {
  clearInterval(monitor);
  if (result.memoryStop) result.passed = false;
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
  if (client?.pid && client.exitCode === null && !client.signalCode) client.kill();
  if (running) await running;
  else pipe?.close();
}
