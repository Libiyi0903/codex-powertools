import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { UpdateCenter, recover } from './installer/center.ts';
import { clientVersionFromPath } from '../src/backend/maintenance/compatibility.ts';
import type { ActivityMonitor } from '../src/backend/maintenance/idle-update.ts';
import { desktopActivity } from './desktop-activity.ts';
import { readState, verifiedRoot } from './installer/state.ts';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { desktopStateDir, project, releases, WatchInterrupted } from './local-release-store.ts';
import { createAssistant, recoverLastRelease } from './desktop-plugin-runtime.ts';
import { RestoreFailure } from './worker-supervisor.ts';
import { WorkerFailure, recordFault, type FaultStage } from './desktop-faults.ts';
import { guardDesktop } from './desktop-guardian.ts';
import { openDesktop, waitForDesktop } from './private-pipe-launcher.ts';
import type { DesktopPipe } from './desktop-pipe.ts';
import type { Summary } from '../src/backend/session/session-binding-controller.ts';

type Phase = 'starting' | 'connected' | 'paused' | 'stopped' | 'client-closed' | 'failed' | 'protected' | 'publish-required';
type Stage = 'desktop' | 'selection' | 'start' | 'handover' | 'poll' | 'maintenance';
type Reason = WorkerFailure['detail'] | 'selection-changed' | 'restore-failed' | 'unavailable';
type Recovery = {
  waitingForFix?: boolean;
  first: Reason; reason: Reason; stage: Stage; attempts: number; release?: string;
  result: 'retrying' | 'restored'; time: number;
};
type State = { phase: Phase; release?: string; update?: string; summary?: Summary; recovery?: Recovery };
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
    async saveRecovery(recovery: Recovery) {
      // One bounded record survives the next launch overwriting state.json.
      const tmp = join(folder, run + '.recovery.tmp');
      await writeFile(tmp, JSON.stringify({ run, recovery }), 'utf8');
      await rename(tmp, join(folder, 'recovery.json'));
    },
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
  // Worker retries are independent of the guardian's service restart budget.
  const recentFailures: number[] = [];
  let paused = mode !== 'active', watcherStarted = false, ready = false;
  let recovery: Recovery | undefined;
  let lastSource: string | undefined, sourceFailures = 0, retryAt = 0;
  // A visible-pane task listener cannot attest to hidden threads. Only a
  // verified same-instance provider may enable unattended installation.
  let updates: UpdateCenter | undefined;
  async function report(state: State) {
    // A sharing violation in the mailbox cannot retire a healthy worker.
    // A cold-start failure still needs a watcher to receive a repaired build.
    try {
      await io.record({ ...state, recovery });
      if (updates && ready && !watcherStarted && !pipe.signal.aborted &&
          (state.phase === 'connected' || state.phase === 'starting') && !readState(root).managed) {
        watcherStarted = true;
        void import('./watch-local-updates.ts').then(({ watchControl }) => watchControl(root).start(io.run))
          .catch(() => { watcherStarted = false; });
      }
    } catch { /* Retry the next heartbeat without touching the session. */ }
  }
  try {
    while (!pipe.signal.aborted) {
      const action = await io.next().catch(() => undefined);
      if (action === 'stop') break;
      if (action === 'pause') {
        paused = true;
        update = undefined;
        if (recovery) delete recovery.waitingForFix;
        updates?.paused();
      }
      if (action === 'resume') {
        paused = false;
        update = undefined;
        retryAt = sourceFailures = recentFailures.length = 0;
        lastSource = undefined;
        recovery = undefined;
      }
      // A user pause is absolute. After the automatic cutoff, poll only
      // for a different validated release, never restart the same bytes.
      let repair: string | undefined;
      if (paused && update === 'suspended' && recovery?.waitingForFix && lastSource) {
        try {
          const state = readState(root);
          if (state.active === 'source' && !state.managed && !state.pending && !state.previous &&
              state.components.includes('desktop')) {
            const builds = releases(root);
            const candidate = builds.candidate(lastSource);
            if (candidate && candidate.key !== lastSource && await builds.resolve(candidate.key) && candidate.valid()) {
              repair = candidate.key;
              paused = false;
              update = undefined;
              retryAt = 0;
              recentFailures.length = 0;
              delete recovery.waitingForFix;
            }
          }
        } catch { /* Preserve suspension during a busy installer or an incomplete write. */ }
      }
      if (paused) {
        if (app) { await app.stop().catch(() => {}); app = undefined; }
        await report({ phase: 'paused', release, update });
        // The normal update loop is suspended. Expired requests from the
        // CLI must still release the shared installation slot.
        if (updates) await recover(root,io.run).catch(()=>{});
      } else if (Date.now() < retryAt) {
        // Poll commands throughout backoff. A failed worker does not own the
        // browser transport, and a retry must never require a desktop restart.
        await report({ phase: 'starting' });
      } else {
        let stage: Stage = 'desktop';
        try {
          if (!ready) {
            await waitForDesktop(pipe);
            ready = true;
          }
          if (!app) {
            stage = 'selection';
            if (home === undefined && !updates) {
              updates = new UpdateCenter(root, undefined, {
                run: io.run, clientVersion, activity, signal: pipe.signal, probe: () => desktopActivity(pipe),
              });
            }
            if (updates) await recover(root, io.run);
            const skip = recovery?.result === 'retrying' && sourceFailures >= 3 ? lastSource : undefined;
            app = await createAssistant({ pipe, home }, root, updates, skip, repair);
            stage = 'start';
            await app.start();
            release = app.release;
          }
          stage = 'handover';
          const result = await app.update();
          if (result !== 'unchanged') {
            update = result;
            if (result === 'updated') release = app.release;
            else if (result === 'kept' || result === 'rolled-back') {
              await recordFault(root, 'update', result === 'kept' ? 'rejected' : 'rollback', 1, release);
            }
          }
          stage = 'poll';
          const summary = await app.tick();
          stage = 'maintenance';
          updates?.synced(summary.windows,summary.settingsOnly,
            summary.counts.reconnecting || summary.split?.reconnecting,
            summary.counts.switching || summary.split?.switching);
          if (recovery?.result === 'retrying' && summary.windows && !summary.counts.reconnecting &&
              !summary.counts.switching && !summary.split?.reconnecting && !summary.split?.switching &&
              (summary.settingsOnly === undefined || summary.settingsOnly === summary.windows)) {
            recovery = { ...recovery, result: 'restored' };
            await recordFault(root, 'recovery', 'restarted', recovery.attempts, release);
            await io.saveRecovery(recovery).catch(() => {});
          }
          await report({ phase: 'connected', release, update, summary });
          void updates?.pulse();
        } catch (error) {
          updates?.paused();
          if (pipe.signal.aborted) break;
          const fault = error instanceof WorkerFailure ? error : undefined;
          const reason = fault ? fault.detail :
            error instanceof WatchInterrupted ? 'selection-changed' :
            error instanceof RestoreFailure ? 'restore-failed' : 'unavailable';
          // A build can pass the handover polls, then crash on every third
          // tick. Brief successful polls must not reset its retry budget.
          const key = fault ? app?.sourceKey : undefined;
          const repeated = key && key === lastSource && recovery && Date.now() - recovery.time < 60_000;
          sourceFailures = repeated ? sourceFailures + 1 : key ? 1 : 0;
          lastSource = key;
          const previous = repeated || recovery?.result === 'retrying' ? recovery : undefined;
          recovery = { stage, reason, first: previous?.first ?? reason, attempts: (previous?.attempts ?? 0) + 1,
            result: 'retrying', release: app?.release, time: Date.now() };
          const logStage: FaultStage = stage === 'handover' ? 'update' :
            stage === 'maintenance' ? 'status' : 'load';
          await recordFault(root, fault?.operation ?? logStage, fault?.reason ?? 'failed', recovery.attempts, recovery.release);
          await report({ phase: 'starting' });
          await io.saveRecovery(recovery).catch(() => {});
          await app?.stop().catch(() => {});
          app = undefined;
          if (pipe.signal.aborted) break;
          const now = Date.now();
          while (recentFailures.length && now - recentFailures[0]! > 60_000) recentFailures.shift();
          recentFailures.push(now);
          // Only accepted local worker faults can move a version pointer. An
          // installer transition, stale worker or bad snapshot vetoes recovery.
          if (key && sourceFailures >= 3 && await recoverLastRelease(root, key)) {
            await recordFault(root, 'recovery', 'rollback', sourceFailures, recovery.release);
            update = 'rolled-back';
            release = undefined;
          } else if (recentFailures.length >= 6 || (!key && recovery.attempts >= 3)) {
            // Do not spin on an unaccepted cold build or a persistently broken service.
            paused = true;
            update = 'suspended';
            if (key && sourceFailures >= 3) recovery.waitingForFix = true;
            await recordFault(root, 'recovery', 'suspended', recentFailures.length, recovery.release);
            await report({ phase: 'paused', release, update });
          } else if (sourceFailures >= 3) {
            // Give a verified replacement a chance to arrive even on the
            // first accepted version, where rollback is not yet possible.
            retryAt = now + Math.min(30000, tickMs * 2 ** Math.min(sourceFailures - 2, 10));
          }
        }
      }
      await wait(tickMs, undefined, { signal: pipe.signal }).catch(() => {});
    }
  } finally {
    await updates?.close();
    await app?.stop().catch(() => {});
  }
  await report({ phase: pipe.signal.aborted ? 'client-closed' : 'stopped', release });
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
