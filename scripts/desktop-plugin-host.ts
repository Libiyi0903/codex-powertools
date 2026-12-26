import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { UpdateCenter, recover } from './installer/center.ts';
import { clientVersionFromPath } from '../src/backend/maintenance/compatibility.ts';
import { desktopActivity } from './desktop-activity.ts';
import type { ActivityMonitor } from '../src/backend/maintenance/idle-update.ts';
import { readState, verifiedRoot } from './installer/state.ts';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { desktopStateDir, project, releases } from './local-release-store.ts';
import { createAssistant, recoverLastRelease } from './desktop-plugin-runtime.ts';
import { WorkerFailure, recordFault, type FaultStage } from './desktop-faults.ts';
import { guardDesktop } from './desktop-guardian.ts';
import { openDesktop, waitForDesktop } from './private-pipe-launcher.ts';
import type { DesktopPipe } from './desktop-pipe.ts';
import type { Summary } from '../src/backend/session/session-binding-controller.ts';

type Phase = 'starting' | 'connected' | 'paused' | 'stopped' | 'client-closed' | 'failed' | 'protected' | 'publish-required';
type State = { phase: Phase; release?: string; update?: string; summary?: Summary };
type Control = 'pause' | 'resume' | 'stop';

// The state file never contains a port, pipe handle, app arguments, directory,
// quota, branch or conversation ID. The random instance ID rejects stale clicks.
export function controls(root = project, run: string = randomUUID()) {
  const folder = desktopStateDir(root);
  const command = join(folder, 'command.json');
  const state = join(folder, 'state.json');
  let previous = '';
  let renewed = 0;
  return {
    run, state, command, root,
    async initialize() { await mkdir(folder, { recursive: true }); },
    async record(value: State) {
      const text = JSON.stringify(value);
      if (previous === text && Date.now() - renewed < 7000) return;
      const tmp = join(folder, run + '.tmp');
      await writeFile(tmp, JSON.stringify({ run, ...value, heartbeat: Date.now() }), { encoding: 'utf8' });
      await rename(tmp, state);
      previous = text;
      renewed = Date.now();
    },
    async next(): Promise<Control | undefined> {
      try {
        const item = JSON.parse(await readFile(command, 'utf8'));
        if (item?.run !== run || !['pause', 'resume', 'stop'].includes(item.action)) return;
        await unlink(command);
        return item.action;
      } catch { return; }
    },
  };
}

export async function runHost(pipe: DesktopPipe, io: ReturnType<typeof controls>, root = io.root,
    home?: string, tickMs = 850, clientVersion?: string, activity?: ActivityMonitor,
    mode: 'active' | 'paused' | 'suspended' = 'active') {
  let app: Awaited<ReturnType<typeof createAssistant>> | undefined;
  let update: string | undefined = mode === 'suspended' ? 'suspended' : undefined;
  let release: string | undefined;
  let paused = mode !== 'active', failures = 0;
  let watcherStarted = false;
  let retryKey: string | undefined, workerFailures = 0;
  // Limit repeated crashes even when a worker briefly passes a health check.
  const recentFailures: number[] = [];
  // A visible-pane task listener cannot attest to hidden threads. Only a
  // verified same-instance provider may enable unattended installation.
  const updates = home === undefined ? new UpdateCenter(root, undefined, {
    run:io.run,clientVersion,activity,signal:pipe.signal,probe:()=>desktopActivity(pipe),
  }) : undefined;
  try {
    await waitForDesktop(pipe);
    if (updates) {
      await recover(root, io.run);
      if (paused) updates.paused();
      else void updates.pulse();
    }
    while (!pipe.signal.aborted) {
      const action = await io.next();
      if (action === 'stop') break;
      if (action === 'pause') { paused = true; updates?.paused(); }
      if (action === 'resume') {
        paused = false;
        failures = 0;
        recentFailures.length = 0;
        retryKey = undefined;
        workerFailures = 0;
        update = undefined;
      }
      if (paused) {
        if (app) { await app.stop().catch(() => {}); app = undefined; }
        await io.record({ phase: 'paused', release, update });
        // The normal update loop is suspended. Expired requests from the
        // CLI must still release the shared installation slot.
        if (updates) await recover(root,io.run).catch(()=>{});
      } else {
        let stage: FaultStage = 'load';
        try {
          if (!app) {
            app = await createAssistant({ pipe, home }, root, updates);
            stage = 'prepare';
            await app.start();
            release = app.release;
          }
          stage = 'update';
          const result = await app.update();
          if (result !== 'unchanged') {
            update = result;
            if (result === 'updated') release = app.release;
            else if (result === 'kept' || result === 'rolled-back') {
              await recordFault(root, 'update', result === 'kept' ? 'rejected' : 'rollback', 1, release);
            }
          }
          stage = 'tick';
          const summary = await app.tick();
          updates?.synced(summary.windows,summary.settingsOnly,
            summary.counts.reconnecting || summary.split?.reconnecting,
            summary.counts.switching || summary.split?.switching);
          stage = 'status';
          await io.record({ phase: 'connected', release, update, summary });
          void updates?.pulse();
          if (updates && !watcherStarted && !readState(root).managed) {
            watcherStarted = true;
            // Development mode must never block the client or break a healthy connection.
            void import('./watch-local-updates.ts').then(({ watchControl }) => watchControl(root).start(io.run)).catch(() => {});
          }
          if (workerFailures > 0) await recordFault(root, 'recovery', 'restarted', workerFailures, release);
          failures = workerFailures = 0;
        } catch (error) {
          updates?.paused();
          if (pipe.signal.aborted) break;
          const key = app?.releaseKey ?? undefined;
          const fault = error instanceof WorkerFailure ? error : undefined;
          await recordFault(root, fault?.operation ?? stage, fault?.reason ?? 'failed', ++failures, key?.slice(0, 10));
          await app?.stop().catch(() => {});
          app = undefined;

          const now = Date.now();
          while (recentFailures.length && now - recentFailures[0]! > 60_000) recentFailures.shift();
          recentFailures.push(now);
          if (!fault || !key || key !== retryKey) workerFailures = 0;
          retryKey = key;
          // Retry the accepted release once. Only worker faults justify
          // changing versions. Never roll back a disk or transport failure.
          if (fault && key && ++workerFailures === 2 && !pipe.signal.aborted) {
            if (await recoverLastRelease(root, key).catch(() => false)) {
              await recordFault(root, 'recovery', 'rollback', failures, key.slice(0, 10));
              update = 'rolled-back';
              release = undefined;
              failures = workerFailures = 0;
            }
          }
          if (failures >= 3 || recentFailures.length >= 6) {
            paused = true;
            update = 'suspended';
            await recordFault(root, 'recovery', 'suspended', recentFailures.length, key?.slice(0, 10));
            await io.record({ phase: 'paused', release, update });
          }
        }
      }
      await wait(tickMs, undefined, { signal: pipe.signal }).catch(() => {});
    }
  } finally {
    await updates?.close();
    await app?.stop().catch(() => {});
  }
  await io.record({ phase: pipe.signal.aborted ? 'client-closed' : 'stopped', release });
}

// The Store launcher, repair preflight and host must check the same slot.
export async function desktopReady(root = project) {
  const state = readState(root);
  if (!state.components.includes('desktop')) throw new Error('未安装桌面组件');
  const store = releases(await verifiedRoot(root,state));
  const build = await store.initial(true);
  if (state.active !== 'source' && !build.request?.startsWith(await store.fingerprint())) {
    throw new Error('桌面快照与安装版本不符');
  }
  return build;
}

export async function startDesktopHost(root: string) {
  let io = controls(root);
  try {
    await io.initialize();
    const ready = await desktopReady(root).catch(() => null);
    if (!ready) {
      await io.record({ phase: 'publish-required' });
      process.exitCode = 2;
    } else {
      await io.record({ phase: 'starting' });
      const exe = process.argv[2] ?? '';
      const version = clientVersionFromPath(exe);
      if (!version) throw new Error('Unverified desktop version');
      // A previous installation may have a pre-guardian launcher. Keep the
      // physical pipe here and use the verified service when available.
      const state = readState(root);
      const active = await verifiedRoot(root, state);
      const service = state.active !== 'source' && state.packages[state.active]?.files['scripts/desktop-service.ts']
        ? pathToFileURL(join(active, 'scripts', 'desktop-service.ts'))
        : new URL('./desktop-service.ts', import.meta.url);
      const { pipe, child } = await openDesktop(exe, undefined, process.argv[3]);
      const args = [root, version, io.run];
      await guardDesktop(child, pipe, root, service, args, async phase => {
        if (phase === 'starting') {
          // Fence commands and detached watchers from the previous service.
          io = controls(root);
          args[2] = io.run;
        }
        await io.record({ phase });
      });
    }
  } catch {
    await io.record({ phase: 'failed' }).catch(() => {});
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    await startDesktopHost(project);
  } catch { process.exitCode = 1; }
}
