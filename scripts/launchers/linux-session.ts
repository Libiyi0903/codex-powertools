import { setTimeout as wait } from 'node:timers/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseVersion } from '../../src/backend/maintenance/state.ts';
import type { UpdateCenter } from '../../src/backend/maintenance/center.ts';
import type { DesktopPipe } from '../desktop-pipe.ts';
import { Supervisor, WorkerFailure, workerRuntime } from '../worker-supervisor.ts';
import { inheritedDesktopPipe, sameBrowser, verifyStartup, type StartupCode } from './linux-private-pipe.ts';
import { desktopDocuments, handoverActivity } from './linux-session-pages.ts';
import { linuxUpdates, type LinuxUpdates } from './linux-updates.ts';
import { linuxMaintenance, type LinuxInstallation, type MaintenanceLog } from './linux-maintenance.ts';
import type { Detail, Reason, Stage } from './linux-diagnostics.ts';

type Phase = 'connecting' | 'waiting' | 'partial' | 'mounted' | 'reconnecting' | 'disconnected' | 'failed';
type Receipt = { phase: Phase; windows: number; mounted: number };
type Check = 'pipe' | 'protocol' | 'identity' | 'updates' | 'worker' | 'prepare' | 'tick' | 'session' | 'shutdown' | 'maintenance';
type Code = Phase | WorkerFailure['reason'] | StartupCode | MaintenanceLog |
  'aborted' | 'spawn-error' | 'exit';
type Diagnostic = { stage: Check; code: Code; ms: number; attempt: number };

// Only fixed categories cross the launcher boundary, never a raw exception,
// CDP response, page identity or account data. The launcher validates again.
function journal(emit?: (event: Diagnostic) => void) {
  return (stage: Check, code: Code, attempt = 0) => {
    try { emit?.({ stage, code, ms: Math.min(86400000, Math.floor(performance.now())), attempt }); }
    catch { /* A diagnostic sink cannot change the outcome of a connection. */ }
  };
}
const entry = new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url);
const startWorker = (pipe: DesktopPipe, url = entry, center?:UpdateCenter) => workerRuntime(url, { pipe }, center);
type Candidate = NonNullable<Awaited<ReturnType<LinuxUpdates['candidate']>>> & {
  verify?():Promise<void>; accept(alive:()=>boolean): Promise<void>;
};
type UpdatePhase = Parameters<LinuxUpdates['report']>[1];

// One observer per proposed handover, independent of both workers. A lost
// host, changed window set, draft or intervening input defers the offer.
async function replace(pipe: DesktopPipe, pid: number, supervisor: Supervisor,
    start: typeof startWorker, targets: Set<string>, next: Candidate, swapping: () => void) {
  let stage: Stage = 'initial', detail: Detail | undefined;
  function note(reason: Reason) {
    detail ??= { stage, reason, target: next.hash };
    return false;
  }
  const activity = handoverActivity(pipe, targets, note);
  let generation: number | undefined;
  let prepared = false, ready = false, interrupted = false;
  function valid() {
    try { return (!interrupted && !pipe.signal.aborted && next.valid()) || note('offer-changed'); }
    catch { return note('offer-changed'); }
  }
  async function idle() {
    if (!valid()) return false;
    if (!await sameBrowser(pipe, pid).catch(() => false)) return note('browser');
    const sample = await activity.sample(true);
    if (!valid()) return false;
    if ((sample.dot && sample.dot !== 'idle') || sample.dotIssue) return note('dot');
    if (sample.state !== 'idle') return note(sample.state === 'busy' ? 'activity-busy' : 'activity-unknown');
    generation ??= sample.generation;
    return sample.generation === generation || note('input');
  }
  async function verify() {
    if (!await idle().catch(() => false)) {
      note('activity-unknown');
      interrupted = true;
      throw new Error('Desktop activity changed');
    }
  }
  try {
    if (!await idle()) return { phase: 'busy', detail } as const;
    stage = 'prepare';
    const candidate = start(desktopDocuments(pipe), next.entry);
    const result = await supervisor.replace({
      ...candidate,
      async prepare() { await candidate.prepare(); prepared = true; stage = 'preflight'; },
    }, {
      valid,
      async verifyAutomatic() {
        await verify();
        await next.verify?.();
        ready = true;
        stage = 'mount';
        swapping();
      },
      async accept() {
        stage = 'commit';
        await verify();
        try { await next.accept(()=>candidate.alive() && valid()); }
        catch (error) { note('accept'); throw error; }
      },
    });
    if (result === 'updated') return { phase: 'updated', candidate } as const;
    // The old worker's preflight failed, the offer changed, or the user
    // became active. Do not blacklist a release on inconclusive evidence.
    if (result === 'unchanged' || (prepared && !ready) || !await idle()) {
      note(prepared && !ready ? 'old-worker' : 'offer-changed');
      return { phase: 'busy', detail } as const;
    }
    await next.reject();
    note('new-worker');
    return { phase: result === 'rolled-back' ? 'recovered' : 'rejected', detail } as const;
  } catch {
    // A failed restoration must never claim a successful mount. Let the
    // next normal tick recover the previous worker on the same private pipe.
    if (stage === 'prepare') note('new-worker');
    return { phase: 'failed', detail: detail ?? { stage: 'restore', reason: 'recovery', target: next.hash } } as const;
  } finally {
    activity.close();
  }
}

// Run the normal desktop worker with the signed-in user's environment.
// No isolated test home, network endpoint or Windows maintenance host.
export async function linuxSession(pipe: DesktopPipe, pid: number, publish: (state: Receipt) => void,
    start = startWorker, updates?: LinuxUpdates, emit?: (event: Diagnostic) => void, installation?:LinuxInstallation) {
  const trace = journal(emit);
  let last: Receipt | undefined;
  function report(phase: Phase, windows = 0, mounted = 0) {
    if (last?.phase === phase && last.windows === windows && last.mounted === mounted) return;
    last = { phase, windows, mounted };
    trace('session', phase);
    publish(last);
  }
  report('connecting');
  let worker: ReturnType<typeof start> | undefined;
  let supervisor: Supervisor | undefined;
  let maintenance:Awaited<ReturnType<typeof linuxMaintenance>>|undefined;
  const launch:typeof startWorker=(connection,url)=>start(connection,url,maintenance?.center);
  let current = updates?.fallback ?? { entry, hash: '' };
  const status = (phase: UpdatePhase, windows = 0, mounted = 0, detail?: Detail) => {
    try { updates?.report(current.hash, phase, windows, mounted, detail); }
    catch { /* A diagnostic write failure never tears down the live UI. */ }
  };
  let stage: Check = 'pipe';
  try {
    if (!await verifyStartup(pipe, pid, trace)) throw new Error('Unverified desktop');
    if (updates) {
      stage = 'updates';
      trace(stage, 'start');
      try {
        current = await updates.initial();
        trace(stage, 'ok');
      } catch {
        trace(stage, 'failed');
        current = updates.fallback;
      }
    }
    if (installation) {
      stage='maintenance';
      maintenance=await linuxMaintenance(pipe,installation,event=>trace('maintenance',event));
      current=await maintenance.initial(current);
    }
    let previous = new Set<string>();
    let failures = 0;
    while (!pipe.signal.aborted) {
      try {
        const first = !worker || !supervisor;
        if (!worker || !supervisor) {
          stage = 'worker';
          trace(stage, 'start', failures + 1);
          worker = launch(desktopDocuments(pipe), current.entry);
          supervisor = new Supervisor(worker);
          stage = 'prepare';
          trace(stage, 'start', failures + 1);
          await worker.prepare();
          trace(stage, 'ok', failures + 1);
        }
        stage = 'tick';
        if (first) trace(stage, 'start', failures + 1);
        const receipts = new Set<string>();
        const summary = await supervisor.tick(receipts);
        const windows = summary.windows;
        if (pipe.signal.aborted) break;
        if (!worker.alive() || !Number.isSafeInteger(windows) || windows < 0 || receipts.size > windows)
          throw new Error('Invalid worker response');
        if (first) trace(stage, 'ok', failures + 1);
        failures = 0;
        // A receipt is only given for a visible navigation button or open
        // panel. Require it on the same page in two consecutive samples.
        if (summary.counts.reconnecting || summary.counts.switching ||
            summary.split?.reconnecting || summary.split?.switching) receipts.clear();
        const mounted = [...receipts].filter(id => previous.has(id)).length;
        report(!windows ? 'waiting' : summary.counts.reconnecting ? 'reconnecting' :
          mounted === windows ? 'mounted' : 'partial', windows, mounted);
        previous = receipts;
        if (maintenance) {
          stage='maintenance';
          await maintenance.tick(summary,receipts);
          if (maintenance.pending && windows && mounted===windows && summary.settingsOnly===undefined) {
            const offer=await maintenance.candidate(async()=>updates ? updates.initial() : {entry,hash:''});
            if (offer) {
              const result=await replace(pipe,pid,supervisor,launch,receipts,offer,()=>{});
              if (result.phase==='updated') {
                worker=result.candidate;
                current=offer;
              } else if (result.phase==='busy') await offer.defer();
              else if (result.phase==='failed') {
                await offer.reject();
                previous.clear();
              }
            }
          }
        }
        if (updates) {
          stage = 'updates';
          if (!windows || mounted !== windows || summary.settingsOnly !== undefined ||
              maintenance && (!maintenance.source || maintenance.pending)) status('waiting', windows, mounted);
          else {
            const next = await updates.candidate(current.hash).catch(() => undefined);
            if (!next || next.hash === current.hash) status('mounted', windows, mounted);
            else {
              const result = await replace(pipe, pid, supervisor, launch, receipts, next,
                () => status('swapping', windows, 0));
              if (result.phase === 'updated') {
                worker = result.candidate;
                current = next;
              }
              if (result.phase === 'failed') previous.clear();
              status(result.phase, windows, result.phase === 'failed' ? 0 : mounted,
                result.phase === 'updated' ? undefined : result.detail);
            }
          }
        }
      } catch (error) {
        if (pipe.signal.aborted) break;
        trace(stage, error instanceof WorkerFailure ? error.reason :
          stage === 'worker' ? 'spawn-error' : 'failed', failures + 1);
        report('reconnecting');
        maintenance?.center.paused();
        previous.clear();
        await supervisor?.stop().catch(() => {});
        supervisor = undefined;
        worker = undefined;
        if (maintenance && !maintenance.source) {
          await maintenance.restore();
          current=updates ? await updates.initial() : {entry,hash:''};
        } else if (updates && current.hash !== updates.fallback.hash) {
          status('failed');
          current = updates.fallback;
        }
        if (++failures >= 3) {
          trace('worker', 'exhausted', failures);
          throw new Error('Worker unavailable');
        }
        stage = 'identity';
        trace(stage, 'start', failures);
        if (!await sameBrowser(pipe, pid).catch(() => false)) {
          trace(stage, 'failed', failures);
          throw new Error('Worker unavailable');
        }
        trace(stage, 'ok', failures);
      }
      await wait(1000, undefined, { signal: pipe.signal });
    }
  } catch {
    if (!pipe.signal.aborted) {
      if (stage==='maintenance') trace(stage,'failed');
      report('failed');
      status('failed');
      return;
    }
  } finally {
    trace('shutdown', pipe.signal.aborted ? 'aborted' : 'exit');
    await maintenance?.close().catch(()=>{});
    await supervisor?.stop().catch(() => {});
  }
  status('offline');
  report('disconnected');
}

if (import.meta.main) {
  let pipe: DesktopPipe | undefined;
  const emit = (event: Diagnostic) => { process.stdout.write(JSON.stringify(event) + '\n'); };
  const trace = journal(emit);
  const report = (value: Receipt) => {
    if (value.phase === 'failed') process.exitCode = 1;
    process.stdout.write(JSON.stringify(value) + '\n');
  };
  try {
    trace('pipe', 'start');
    const args = process.argv.slice(2);
    if (args.length !== 3 || !args.every(x => /^[1-9]\d{0,8}$/.test(x))) throw new Error();
    pipe = inheritedDesktopPipe(Number(args[0]), Number(args[1]));
    trace('pipe', 'ok');
    const root=fileURLToPath(new URL('../../',import.meta.url));
    const updates=linuxUpdates();
    await linuxSession(pipe, Number(args[2]), report, startWorker, updates, emit, {
      state:process.env.POWERTOOLS_LINUX_STATE??'',host:basename(root),version:baseVersion(root),
      clientVersion:process.env.POWERTOOLS_LINUX_CLIENT_VERSION, paired:!!updates,
    });
  } catch {
    trace(pipe ? 'session' : 'pipe', pipe ? 'failed' : 'invalid');
    report({ phase: 'failed', windows: 0, mounted: 0 });
  } finally {
    pipe?.close();
  }
}
