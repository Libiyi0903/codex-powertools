// Starts only a new disposable, empty Codex profile. All commands target its
// inherited pipe and all files are inside the directory supplied by the wrapper.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { controls, runHost } from '../../scripts/desktop-plugin-host.ts';
import { openDesktop, packageLauncher, waitForDesktop } from '../../scripts/private-pipe-launcher.ts';
import { IsolatedSource, project, releases } from '../../scripts/local-release-store.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { makeSession, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

let stage = 'isolation';
const checks: string[] = [];
async function check() {
  const exe = process.argv[2]!;
  const dir = await realpath(process.argv[3]!);
  assert.match(relative(await realpath(tmpdir()), dir), /^codex-powertools-pipe-test-[a-f0-9]{32}$/);
  const home = join(dir, 'empty-home');
  const profile = join(dir, 'profile');
  const root = join(dir, 'copy');
  await mkdir(root);
  await mkdir(profile);
  await mkdir(home);
  const mode = process.argv[4];
  const taskbar = (...args: string[]): { native: number; legacy: number; passed: boolean } =>
    JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      join(project, 'tests', 'desktop', 'taskbar-check.ps1'), ...args],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 }));
  const before = mode === 'taskbar' ? taskbar('-Snapshot') : undefined;
  // Deliberately larger than Number.MAX_SAFE_INTEGER. Only the isolated
  // activation below receives this tag. Reopening uses the watcher's output.
  const originalTag = mode === 'notification' ? '8765432109876543210' : undefined;
  let forwardedTag: string | undefined;
  const automatic = mode === 'auto' || mode === 'auto-visible' || mode === 'taskbar' || !!originalTag;
  if (mode === 'ordinary' || mode === 'repair' || mode === 'background' || automatic) {
    stage = originalTag ? 'notification-cold-start' : 'ordinary-cold-start';
    const visible = mode === 'auto-visible' || mode === 'taskbar' || !!originalTag;
    const args = ['--user-data-dir=' + profile];
    if (originalTag) args.push('type=click&tag=' + originalTag);
    const ordinary = spawn(automatic ? await packageLauncher(exe) : exe, args, {
      argv0: exe, windowsHide: !visible, stdio: 'ignore', cwd: dir, env: { ...process.env, CODEX_HOME: home },
    });
    try {
      await wait(4500);
      assert.equal(ordinary.exitCode, null);
      assert.ok(ordinary.pid);
      checks.push(stage);
      if (mode === 'background' || automatic) {
        stage = visible ? 'visible-main-before-repair' : 'no-main-window-before-repair';
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          'if ((Get-Process -Id ' + ordinary.pid + ' -ErrorAction Stop).MainWindowHandle ' +
          (visible ? '-eq' : '-ne') + ' 0) {exit 1}'],
          { windowsHide: true, timeout: 10000 });
        checks.push(stage);
      } else {
        stage = 'late-pipe-request-refused';
        const late = await openDesktop(exe, dir);
        try {
          await assert.rejects(waitForDesktop(late.pipe, 7000));
          for (let i = 0; i < 30 && late.child.exitCode === null; i++) await wait(100);
          assert.equal(late.child.exitCode, 0);
          assert.equal(ordinary.exitCode, null);
          assert.ok(late.pipe.signal.aborted);
          checks.push(stage);
        } finally {
          late.pipe.close();
          if (late.child.exitCode === null && !late.child.signalCode) late.child.kill();
        }
      }
      if (mode === 'ordinary') return;
      if (before) {
        stage = 'native-group-before-repair';
        assert.ok(taskbar('-ExpectedNative', String(before.native + 1), '-ExpectedLegacy', String(before.legacy)).passed);
        checks.push(stage);
      }
      stage = automatic ? 'automatic-quit-no-confirmation' : 'graceful-quit';
      const outcome = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
        join(project, 'tests', 'desktop', 'quit-fixture.ps1'), '-FixtureId', String(ordinary.pid), '-FixtureRoot', dir,
        ...(automatic ? ['-Automatic'] : []), ...(originalTag ? ['-Notification'] : [])],
        { windowsHide: true, encoding: 'utf8', timeout: 60000 });
      if (originalTag) {
        forwardedTag = outcome.trim();
        assert.equal(forwardedTag, originalTag);
        checks.push('notification-tag-forwarded');
      } else assert.equal(outcome.trim(), 'graceful-exit-confirmed');
      for (let i = 0; i < 30 && ordinary.exitCode === null; i++) await wait(100);
      assert.notEqual(ordinary.exitCode, null);
      checks.push(stage);
      stage = 'same-profile-relaunch';
    } finally { if (ordinary.exitCode === null && !ordinary.signalCode) ordinary.kill(); }
  }
  await cp(join(project, 'src'), join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  // As in lifecycle.ts, the native app owns empty-home and may create an
  // authoritative SQLite index there. Synthetic threads belong to the worker.
  const fixtureHome = join(dir, 'fixture-home');
  const session = await makeSession(fixtureHome, threadA, 'Alpha');
  await mkdir(session.cwd);
  if (originalTag) {
    // Only our empty test profile exposes the synthetic folder label.
    const gitUI = join(root, 'src/frontend/git/branch-menu.ts');
    const source = await readFile(gitUI, 'utf8');
    await writeFile(gitUI, source.replace("mode: 'closed'", "mode: 'open'"));
    await mkdir((await makeSession(fixtureHome, threadB, 'Bravo')).cwd);
  }
  const io = controls(root);
  await io.initialize();
  const builds = releases(root);
  const publish = async () => builds.publish(await builds.fingerprint());
  const first = await publish();
  const recovery = mode === 'recovery';
  const { pipe, child } = await openDesktop(exe, dir, forwardedTag, recovery);
  let running: Promise<void> | undefined;
  let failed = false;
  const state = async () => {
    try { return JSON.parse(await readFile(io.state, 'utf8')); } catch { return {}; }
  };
  const until = async (test: () => Promise<boolean>) => {
    for (let i = 0; i < (recovery ? 240 : 90); i++) {
      if (failed || child.exitCode !== null) break;
      if (await test()) return;
      await wait(100);
    }
    const current = await state();
    console.error('Desktop fixture timeout', { stage, phase: current.phase, counts: current.summary?.counts });
    assert.fail('Timed out');
  };
  const command = async (action: string) => writeFile(io.command, JSON.stringify({ run: io.run, action }));
  try {
    checks.push(stage);
    stage = 'private-transport';
    await waitForDesktop(pipe, 17000);
    stage = 'native-package-identity';
    const identity = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      join(project, 'tests', 'desktop', 'package-check.ps1'), '-ClientId', String(child.pid), '-TestProfile', profile,
      ...(originalTag ? ['-NotificationTag', originalTag] : [])],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(JSON.parse(identity).appIdMatch, true);
    if (originalTag) checks.push('notification-argv-preserved');
    checks.push(stage);
    stage = 'private-transport';
    const pages = async () => (await pipe.rpc<{ targetInfos: { targetId: string; url: string; type: string }[] }>(
      'Target.getTargets')).targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app:'));
    const targets = await pages();
    assert.equal(targets.length, 1);
    const targetId = targets[0]!.targetId;
    const { sessionId } = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const { frameTree } = await pipe.rpc<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {}, sessionId);
    const { executionContextId } = await pipe.rpc<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: 'PowertoolsPrivateTest',
    }, sessionId);
    const evaluate = async (expression: string) => {
      const value = await pipe.rpc<{ result: { value: boolean }; exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression, contextId: executionContextId, returnByValue: true,
      }, sessionId);
      assert.ok(!value.exceptionDetails);
      return value.result.value === true;
    };
    await until(() => evaluate('document.readyState==="complete"'));
    assert.equal(await evaluate('(' + fixture.toString() + ')(' + JSON.stringify(threadA) + ')'), true);
    checks.push(stage);
    stage = 'no-tcp-listener';
    const query = '$ErrorActionPreference="Stop";$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + child.pid +
      '";if(!$p.CommandLine.Contains("--remote-debugging-pipe") -or !$p.CommandLine.Contains($env:POWERTOOLS_TEST_PROFILE)' +
      ' -or $p.CommandLine.Contains("--remote-debugging-port")){exit 3};' +
      '$listeners=@(Get-NetTCPConnection -State Listen | Where-Object OwningProcess -EQ $p.ProcessId);' +
      'if($listeners.Count){exit 4};if((Get-Process -Id $p.ProcessId).MainWindowHandle -eq 0){Write-Output "hidden"}else{Write-Output "visible"}';
    const listeners = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
      windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, POWERTOOLS_TEST_PROFILE: profile },
    });
    assert.equal(listeners.trim(), recovery ? 'hidden' : 'visible');
    checks.push(stage);
    checks.push('initial-window-' + listeners.trim());
    if (before) {
      stage = 'taskbar-native-count';
      const after = taskbar('-ExpectedNative', String(before.native + 1), '-ExpectedLegacy', String(before.legacy));
      assert.ok(after.passed);
      checks.push(stage);
      console.log(JSON.stringify({ before, after }));
    }
    stage = 'mounted-after-ready';
    // Inject only at this test's worker transport. The independent DOM probe
    // keeps using the untouched pipe, even when all worker queries fail.
    let failScan = false, failedScans = 0;
    const workerPipe: DesktopPipe = {
      ...pipe,
      rpc(method, params, sessionId) {
        if (failScan && method === 'Target.getTargets') {
          failedScans++;
          return Promise.reject(new Error('fixture: private scan failed'));
        }
        return pipe.rpc(method, params, sessionId);
      },
    };
    running = runHost(recovery ? workerPipe : pipe, io, root, fixtureHome, recovery ? 850 : 135)
      .catch(() => { failed = true; });
    const mounted = () => evaluate('!!fixture.host() && !!fixture.gitHost() && fixture.inline() && fixture.nativeIntact() && ' +
      'fixture.editor.textContent === "test draft" && fixture.root.querySelectorAll("[data-codex-powertools]").length === 1');
    await until(async () => (await state()).summary?.counts?.bound === 1 && await mounted());
    assert.equal((await state()).release, first.slice(0, 10));
    checks.push(stage);
    if (recovery) {
      const renderer = join(root, 'src/frontend/shell/desktop-renderer.ts');
      const source = await readFile(renderer, 'utf8');
      const pointer = (name: string) => readFile(join(root, '.runtime', name), 'utf8');
      stage = 'refuse-instrumented-release';
      await writeFile(renderer, source + '\n// @powertools-isolated-only\n');
      await assert.rejects(publish(), IsolatedSource);
      assert.equal(await pointer('accepted'), first);
      assert.equal(await pointer('ready'), first);
      assert.ok(await mounted());
      checks.push(stage);
      stage = 'accept-before-failure';
      await writeFile(renderer, source + '\n// second checked revision\n');
      const second = await publish();
      await until(async () => (await state()).release === second.slice(0, 10) && await mounted());
      assert.equal(await pointer('accepted'), second);
      assert.equal(await pointer('previous'), first);
      checks.push(stage);
      stage = 'fail-active-poll-and-two-starts';
      failScan = true;
      const record = io.record;
      const failures: string[] = [];
      io.record = async status => {
        await record(status);
        if (status.phase !== 'starting' || !status.recovery) return;
        failures.push(status.recovery.stage);
        if (status.recovery.attempts === 3) failScan = false;
      };
      await until(async () => (await state()).recovery?.result === 'restored' && await mounted());
      assert.deepEqual(failures, ['poll', 'start', 'start']);
      assert.ok(failedScans >= 3);
      assert.equal(await pointer('accepted'), first);
      assert.equal(await pointer('rejected'), second);
      const diagnostic = await pointer('desktop-host/recovery.json');
      assert.doesNotMatch(diagnostic, /private scan|test draft|[\\/]/);
      assert.equal(JSON.parse(diagnostic).recovery.attempts, 3);
      checks.push(stage);
      stage = 'same-process-pipe-page-draft-and-binding';
      await wait(9000); // Survive the renderer lease, not just a stale UI.
      const stable = await state();
      assert.equal(stable.run, io.run);
      assert.equal(stable.phase, 'connected');
      assert.equal(stable.update, 'rolled-back');
      assert.equal(stable.release, first.slice(0, 10));
      assert.equal(stable.summary.counts.bound, 1);
      assert.equal(child.exitCode, null);
      assert.equal(pipe.signal.aborted, false);
      assert.deepEqual((await pages()).map(t => t.targetId), [targetId]);
      assert.ok(await mounted());
      checks.push(stage);
      stage = 'accept-follow-up-update';
      await writeFile(renderer, source + '\n// repaired revision\n');
      const third = await publish();
      await until(async () => (await state()).release === third.slice(0, 10) && await mounted());
      assert.equal(await pointer('accepted'), third);
      checks.push(stage);
      console.log(JSON.stringify({ pid: child.pid, failures, failedScans, release: stable.release,
        samePipe: true, sameTarget: true, bound: 1, draftIntact: true, recovery: stable.recovery }));
      await command('stop');
      await until(async () => (await state()).phase === 'stopped');
      await running;
      assert.equal(failed, false);
      await pipe.rpc('Target.detachFromTarget', { sessionId });
      return;
    }
    for (const [name, args] of [
      ['ordinary', []],
      ['protocol', ['--single-argument', 'codex://']],
      ['notification', ['type=click&tag=1234567890123456789']],
    ] as const) {
      stage = name + '-argument-reuse';
      const extra = spawn(exe, ['--user-data-dir=' + profile, ...args], {
        windowsHide: true, stdio: 'ignore', cwd: dir, env: { ...process.env, CODEX_HOME: home },
      });
      try {
        await until(async () => extra.exitCode !== null);
        assert.equal(extra.exitCode, 0);
        assert.equal(child.exitCode, null);
        assert.deepEqual((await pages()).map(t => t.targetId), [targetId]);
        assert.equal(await mounted(), true);
      } finally { if (extra.exitCode === null && !extra.signalCode) extra.kill(); }
      checks.push(stage);
    }
    if (originalTag) {
      // Simulate the host's navigation separately. Successful parameter
      // delivery alone does not prove which thread a native click selected.
      stage = 'simulated-host-navigation-rebind';
      const folder = 'fixture.git("[data-git=folder]")?.textContent';
      await until(() => evaluate(folder + ' === "Alpha"'));
      await evaluate('fixture.portal.dataset.aboveComposerConversationId = ' + JSON.stringify(threadB));
      await until(async () => await mounted() && await evaluate(folder + ' === "Bravo"'));
      assert.deepEqual((await pages()).map(t => t.targetId), [targetId]);
      checks.push(stage);
    }
    const visible = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
      windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, POWERTOOLS_TEST_PROFILE: profile },
    });
    assert.equal(visible.trim(), 'visible');
    checks.push('activated-window-' + visible.trim());
    stage = 'private-pause';
    await command('pause');
    await until(async () => (await state()).phase === 'paused' && await evaluate('!fixture.host() && !fixture.gitHost()'));
    assert.equal(child.exitCode, null);
    checks.push(stage);
    stage = 'private-resume';
    await command('resume');
    await until(async () => (await state()).phase === 'connected' && await mounted());
    checks.push(stage);
    stage = 'private-hot-update';
    const renderer = join(root, 'src/frontend/shell/desktop-renderer.ts');
    const source = await readFile(renderer, 'utf8');
    const upgraded = source.replace("marker.dataset.codexPowertools = 'metrics';",
      "marker.dataset.codexPowertools = 'metrics'; marker.dataset.testBuild = 'updated-build';");
    assert.notEqual(upgraded, source);
    await writeFile(renderer, upgraded);
    const second = await publish();
    await until(async () => (await state()).release === second.slice(0, 10) && await mounted() &&
      await evaluate('fixture.host().dataset.testBuild==="updated-build"'));
    checks.push(stage);
    stage = 'private-rollback';
    await writeFile(renderer, source.replace('const scope = globalThis', 'throw new Error("test"); const scope = globalThis'));
    await publish();
    await until(async () => (await state()).update === 'rolled-back' && await mounted() &&
      await evaluate('fixture.host().dataset.testBuild==="updated-build"'));
    checks.push(stage);
    stage = 'private-stop';
    await command('stop');
    await until(async () => (await state()).phase === 'stopped');
    await running;
    assert.ok(!failed);
    assert.ok(await evaluate('!fixture.host() && !fixture.gitHost() && fixture.nativeIntact() && fixture.editor.textContent==="test draft"'));
    await pipe.rpc('Target.detachFromTarget', { sessionId });
    pipe.close();
    await wait(2500);
    assert.equal(child.exitCode, null);
    checks.push(stage);
  } finally {
    pipe.close();
    await running;
    if (!child.signalCode && child.exitCode === null) child.kill();
  }
}

try {
  await check();
  console.log(JSON.stringify({ passed: true, checks }));
} catch (error) {
  const line = error instanceof Error ? error.stack?.match(/private-check\.ts:(\d+):/)?.[1] : undefined;
  const code = error && typeof error === 'object' && 'status' in error ? error.status : '';
  console.error('Private desktop test failed at ' + stage + ' line ' + (line ?? '?') + ' code ' + code);
  process.exitCode = 1;
}
