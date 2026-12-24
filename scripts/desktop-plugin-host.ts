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
import { desktopStateDir, project, releases } from './local-release-store.ts';
import { createAssistant } from './desktop-plugin-runtime.ts';
import { openDesktop, waitForDesktop } from './private-pipe-launcher.ts';
import type { DesktopPipe } from './desktop-pipe.ts';
import type { Summary } from '../src/backend/session/session-binding-controller.ts';

type Phase = 'starting' | 'connected' | 'paused' | 'stopped' | 'client-closed' | 'failed' | 'publish-required';
type State = { phase: Phase; release?: string; update?: string; summary?: Summary };
type Control = 'pause' | 'resume' | 'stop';

// The state file never contains a port, pipe handle, app arguments, directory,
// quota, branch or conversation ID. The random instance ID rejects stale clicks.
export function controls(root = project) {
  const folder = desktopStateDir(root);
  const command = join(folder, 'command.json');
  const state = join(folder, 'state.json');
  const run = randomUUID();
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
    home?: string, tickMs = 850, clientVersion?: string, activity?: ActivityMonitor) {
  let app: Awaited<ReturnType<typeof createAssistant>> | undefined;
  let update: string | undefined;
  let release: string | undefined;
  let paused = false, failures = 0;
  let watcherStarted = false;
  // A visible-pane task listener cannot attest to hidden threads. Only a
  // verified same-instance provider may enable unattended installation.
  const updates = home === undefined ? new UpdateCenter(root, undefined, {
    run:io.run,clientVersion,activity,signal:pipe.signal,probe:()=>desktopActivity(pipe),
  }) : undefined;
  try {
    await waitForDesktop(pipe);
    if (updates) {
      await recover(root, io.run);
      void updates.pulse();
    }
    while (!pipe.signal.aborted) {
      const action = await io.next();
      if (action === 'stop') break;
      if (action === 'pause') { paused = true; updates?.paused(); }
      if (action === 'resume') paused = false;
      if (paused) {
        if (app) { await app.stop(); app = undefined; }
        await io.record({ phase: 'paused', release });
        // The normal update loop is suspended. Expired requests from the
        // CLI must still release the shared installation slot.
        if (updates) await recover(root,io.run).catch(()=>{});
      } else {
        try {
          if (!app) {
            app = await createAssistant({ pipe, home }, root, updates);
            await app.start();
            release = app.release;
          }
          const result = await app.update();
          if (result !== 'unchanged') {
            update = result;
            if (result === 'updated') release = app.release;
          }
          const summary = await app.tick();
          updates?.synced(summary.windows,summary.settingsOnly,
            summary.counts.reconnecting || summary.split?.reconnecting,
            summary.counts.switching || summary.split?.switching);
          await io.record({ phase: 'connected', release, update, summary });
          void updates?.pulse();
          if (updates && !watcherStarted && !readState(root).managed) {
            watcherStarted = true;
            // Development mode must never block the client or break a healthy connection.
            void import('./watch-local-updates.ts').then(({ watchControl }) => watchControl(root).start(io.run)).catch(() => {});
          }
          failures = 0;
        } catch {
          updates?.paused();
          if (pipe.signal.aborted) break;
          await app?.stop().catch(() => {});
          app = undefined;
          if (++failures >= 3) throw new Error('Assistant unavailable');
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
  const io = controls(root);
  let pipe: DesktopPipe | undefined;
  try {
    await io.initialize();
    const ready = await desktopReady(root).catch(() => null);
    if (!ready) {
      await io.record({ phase: 'publish-required' });
      process.exitCode = 2;
    } else {
      await io.record({ phase: 'starting' });
      const exe = process.argv[2] ?? '';
      ({ pipe } = await openDesktop(exe, undefined, process.argv[3]));
      await runHost(pipe, io, root, undefined, 850, clientVersionFromPath(exe), desktopActivity(pipe));
    }
  } catch {
    await io.record({ phase: 'failed' }).catch(() => {});
    process.exitCode = 1;
  } finally { pipe?.close(); }
}

if (import.meta.main) {
  try {
    const active = await verifiedRoot(project,readState(project));
    if (active === project) await startDesktopHost(project);
    else {
      const host = await import(pathToFileURL(join(active,'scripts','desktop-plugin-host.ts')).href);
      await host.startDesktopHost(project);
    }
  } catch { process.exitCode = 1; }
}
