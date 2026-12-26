import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { project, releases } from '../../scripts/local-release-store.ts';
import { packageLauncher, waitForDesktop } from '../../scripts/private-pipe-launcher.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { exampleRows, makeSession, threadA } from '../fixtures/metrics-fixtures.ts';

// Runs inside the disposable host only, using its inherited pipe. The live
// desktop has neither this profile nor a connection to this test.
export async function probe(pipe: DesktopPipe, run: string) {
  await waitForDesktop(pipe);
  const { targetInfos } = await pipe.rpc<{ targetInfos: { type: string; url: string; targetId: string }[] }>('Target.getTargets');
  const pages = targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app:'));
  assert.equal(pages.length, 1);
  const { sessionId } = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget',
    { targetId: pages[0]!.targetId, flatten: true });
  try {
    const { frameTree } = await pipe.rpc<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {}, sessionId);
    const { executionContextId } = await pipe.rpc<{ executionContextId: number }>('Page.createIsolatedWorld',
      { frameId: frameTree.frame.id, worldName: 'PowertoolsLifecycleTest' }, sessionId);
    async function check(stage: string, expression: string) {
      for (let i = 0; i < 100; i++) {
        const reply = await pipe.rpc<{ result: { value: boolean }; exceptionDetails?: unknown }>('Runtime.evaluate',
          { expression, contextId: executionContextId, returnByValue: true }, sessionId);
        assert.ok(!reply.exceptionDetails);
        if (reply.result.value === true) return;
        await wait(150);
      }
      const diag = await pipe.rpc<{ result: { value?: Record<string,boolean> } }>('Runtime.evaluate', {
        expression: `typeof fixture !== "undefined" && ({
          connected:fixture.root.isConnected, host:!!fixture.host(), git:!!fixture.gitHost(),
          inline:!!fixture.host() && fixture.inline(), native:fixture.nativeIntact(),
          draft:fixture.editor.textContent==="test draft", visible:fixture.host()?.style.visibility==="visible",
          unique:fixture.root.querySelectorAll("[data-codex-powertools]").length===1
        })`, contextId: executionContextId, returnByValue: true,
      }, sessionId);
      throw new Error('Fixture timeout ' + stage + ' ' + JSON.stringify(diag.result.value));
    }
    await check('document', 'document.readyState==="complete"');
    await check('composer', '(' + fixture.toString() + ')(' + JSON.stringify(threadA) + ')');
    const mounted = '!!fixture.host() && !!fixture.gitHost() && fixture.inline() && fixture.nativeIntact() && ' +
      'fixture.editor.textContent==="test draft" && fixture.root.querySelectorAll("[data-codex-powertools]").length===1';
    await check('mount', mounted);
    await wait(2000);
    await check('stable', mounted);
    await writeFile(join(project, '.runtime', run + '.mounted'), 'inline+git+draft');
  } finally {
    await pipe.rpc('Target.detachFromTarget', { sessionId });
  }
}

// Prepare an independent project, including the actual Start and Launch entry points.
async function prepare(dir: string) {
  for (const part of ['scripts', 'src', 'tests/fixtures', 'tests/desktop/lifecycle.ts']) {
    await cp(join(project, part), join(dir, part), { recursive: true });
  }
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await mkdir(join(dir, 'profile'));
  // The Store app can create its own SQLite index in CODEX_HOME. Keep the
  // worker's synthetic rollouts separate from that empty native index.
  await mkdir(join(dir, 'empty-home'));
  const session = await makeSession(join(dir, 'fixture-home'), threadA, 'Alpha');
  await mkdir(session.cwd);
  await appendFile(session.file, exampleRows().map(row => JSON.stringify(row)).join('\n') + '\n');
  const builds = releases(dir);
  const hash = await builds.fingerprint();
  await builds.publish(hash);
  await writeFile(join(dir, '.runtime', 'watch.enabled'), 'off');
  const path = join(dir, 'scripts', 'desktop-plugin-host.ts');
  const source = await readFile(path, 'utf8');
  const entry = 'const { pipe, child } = await openDesktop(exe, undefined, process.argv[3]);';
  assert.equal(source.split(entry).length, 2);
  const test = [
    "const dir = await realpath(project);",
    "assert.match(relative(await realpath(tmpdir()), dir), /^codex-powertools-pipe-test-[a-f0-9]{32}$/);",
    "const { pipe, child } = await openDesktop(exe, dir, process.argv[3]);",
    "void probe(pipe, io.run).catch(e => writeFile(join(dir, '.runtime', io.run + '.probe-failed'), " +
      "e.message?.startsWith('Fixture timeout ') ? e.message : 'probe line ' + (e.stack?.match(/lifecycle\\.ts:(\\d+)/)?.[1] ?? '?')));",
  ].join('\n');
  const imports = "import assert from 'node:assert/strict'; import { realpath } from 'node:fs/promises'; " +
    "import { tmpdir } from 'node:os'; import { relative } from 'node:path'; import { probe } from '../tests/desktop/lifecycle.ts';\n";
  const service = join(dir, 'scripts', 'desktop-service.ts');
  const childSource = await readFile(service, 'utf8');
  const launch = 'await runHost(pipe, io, root, undefined, 850, version, desktopActivity(pipe), mode);';
  assert.equal(childSource.split(launch).length, 2);
  await writeFile(path, imports + source.replace(entry, test));
  // Keep the production guardian, IPC and service mode. Redirect only data
  // access to the isolated fixture's synthetic session.
  await writeFile(service, "import { join as fixtureJoin } from 'node:path';\n" + childSource.replace(launch,
    launch.replace('root, undefined', "root, fixtureJoin(root, 'fixture-home')")));
  console.log(hash.slice(0, 10));
}

if (import.meta.main) {
  const [, , folder, exe, activation] = process.argv;
  const dir = await realpath(folder!);
  assert.match(relative(await realpath(tmpdir()), dir), /^codex-powertools-pipe-test-[a-f0-9]{32}$/);
  if (!exe) await prepare(dir);
  else {
    const args = ['--user-data-dir=' + join(dir, 'profile')];
    if (activation) args.push(activation);
    const child = spawn(await packageLauncher(exe), args, {
      argv0: exe, windowsHide: !activation, cwd: dir, stdio: 'ignore',
      env: { ...process.env, CODEX_HOME: join(dir, 'empty-home') },
    });
    assert.ok(child.pid);
    child.unref();
    console.log(child.pid);
  }
}
