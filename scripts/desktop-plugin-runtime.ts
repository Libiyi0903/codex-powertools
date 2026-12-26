import { releases, WatchInterrupted } from './local-release-store.ts';
import { RestoreFailure, Supervisor, workerRuntime } from './worker-supervisor.ts';
import type { Connection } from './worker-supervisor.ts';
import type { UpdateCenter } from './installer/center.ts';
import { identify } from './installer/feed.ts';
import { finish, locked, readState, transitionValid, verifiedRoot, type State, type Transition } from './installer/state.ts';

// Local snapshots and installed versions have distinct rollback protocols.
// Never let a late crash report take over an installer transition.
export async function recoverLastRelease(root: string, failedKey: string): Promise<boolean> {
  const local = (s: State) => s.active === 'source' && !s.managed && !s.pending && !s.previous &&
    s.components.includes('desktop');
  try {
    const before = readState(root);
    if (!local(before)) return false;
    const allowed = () => {
      const state = readState(root);
      return local(state) && state.epoch === before.epoch;
    };
    return await locked(root, async state => {
      if (!local(state) || state.epoch !== before.epoch) return false;
      return releases(root).rollback(failedKey, allowed);
    });
  } catch {
    // Corrupt or busy state is not permission to move a pointer.
    return false;
  }
}

// Private pipe and isolated desktop checks use the same publication and handover path.
export async function createAssistant(connection: Connection, root?: string, updates?: UpdateCenter,
    failedSource?: string, requiredRepair?: string) {
  const state = updates ? readState(updates.root) : undefined;
  let active = state?.active ?? 'source';
  let builds = releases(updates && state ? await verifiedRoot(updates.root,state) : root);
  const current = await builds.initial('pipe' in connection, active === 'source' ? failedSource : undefined);
  // A repair request can disappear between the host's check and selection.
  // Do not recreate the same failed worker when that happens.
  if (active === 'source' && failedSource && failedSource === current.request) throw new WatchInterrupted();
  if (requiredRepair && (active !== 'source' || state?.managed || state?.pending || state?.previous ||
      current.pending?.key !== requiredRepair)) throw new WatchInterrupted();
  if (active!=='source' && !current.request?.startsWith(await builds.fingerprint())) throw new Error('Invalid installed build');
  let cold = !!state?.previous;
  let pending = current.pending;
  function check() {
    if (pending && !pending.valid()) throw new WatchInterrupted();
  }
  check();
  const app = new Supervisor(workerRuntime(current.entry, connection, updates));
  let last = current.request;
  // A cold worker may initially have no windows. Until it is accepted every
  // mount, including a later retry, is still subject to the original gate.
  async function mount(start = false) {
    check();
    let state = start ? await app.start(check) : await app.tick();
    check();
    if ((pending || cold) && state.settingsOnly!==undefined && state.windows) {
      if (state.settingsOnly!==state.windows) return state;
      const second = await app.tick();
      check();
      if(second.windows!==state.windows || second.settingsOnly!==state.windows)return second;
      state=second;
    }
    if (state.windows && !state.counts.reconnecting && !state.counts.switching) {
      if (pending) {
        await pending.accept();
        pending = null;
      }
      if (updates && cold) await locked(updates.root,async s=>{
        if(s.active===active)delete s.previous;
      }).then(()=>{cold=false;}).catch(()=>{ /* Retry without tearing down a healthy window. */ });
    }
    return state;
  }
  async function changeSource(center: UpdateCenter, transition: Transition) {
    const valid = () => transitionValid(center.root,transition) &&
      (!transition.automatic || !!center.desktop?.valid(transition));
    let candidateKey: string | undefined;
    const rollback = async (restoreFailed = false) => {
      const cancelled = !restoreFailed && transition.automatic && center.desktop?.interrupted(transition);
      if(transition.automatic && !cancelled)await center.desktop?.failure(candidateKey);
      await finish(center.root,transition,restoreFailed ? 'restore-failed' : cancelled ? 'cancelled' : false);
    };
    try {
      const state = readState(center.root);
      const targetInfo=state.packages[transition.target]?.info;
      if (targetInfo && transition.automatic) candidateKey=identify(targetInfo);
      if (!valid()) throw new WatchInterrupted();
      // CLI and legacy workers may not know the connected host's capabilities.
      if (targetInfo && center.blocked(targetInfo)) throw new Error('Incompatible package');
      // A manual request may wait for a remount, but not beyond its deadline.
      // Do not reread the entire staged package on every waiting poll.
      const before = await app.tick();
      if (!valid()) throw new WatchInterrupted();
      if (!before.windows || before.counts.switching || before.counts.reconnecting ||
          before.split?.switching || before.split?.reconnecting ||
          (before.settingsOnly !== undefined && before.settingsOnly !== before.windows)) {
        if (transition.automatic) await finish(center.root,transition,'cancelled');
        return 'unchanged';
      }
      const target = releases(await verifiedRoot(center.root,state,transition.target));
      const next = await target.initial('pipe' in connection);
      if (transition.target!=='source' && !next.request?.startsWith(await target.fingerprint())) throw new Error('Invalid installed build');
      const live = () => valid() && (!next.pending || next.pending.valid());
      if (!live()) throw new WatchInterrupted();
      if(transition.automatic)await center.desktop!.verify(transition);
      const candidate = workerRuntime(next.entry, connection,center);
      const ready = () => candidate.alive() && live();
      const result = await app.replace(candidate, {
        valid:live,
        verifyAutomatic: transition.automatic ? () => center.desktop!.verify(transition) : undefined,
        async accept(){
          await next.pending?.accept();
          await finish(center.root,transition,true,()=>center.desktop!.verify(transition),ready);
        }
      });
      if(result==='updated') {
        active=transition.target;
        builds=target;
        pending=null;
        last=next.request;
        return result;
      }
      await rollback();
      return result;
    } catch (error) {
      await rollback(error instanceof RestoreFailure).catch(()=>{});
      // Let the host retire this session and reattach the last selected
      // worker. A failed recovery must never look like a healthy old worker.
      if (error instanceof RestoreFailure) throw error;
      return 'kept';
    }
  }
  return {
    get release() { return last?.slice(0, 10); },
    get sourceKey() { return active === 'source' && !pending ? last ?? undefined : undefined; },
    start: () => mount(true),
    async update() {
      check();
      if (updates) {
        let s;
        try { s=readState(updates.root); } catch { return 'kept'; }
        if(s.pending)return changeSource(updates,s.pending);
        if(s.active!==active || active!=='source')return 'unchanged';
      }
      const next = builds.candidate();
      if (!next || next.key === last) return 'unchanged';
      const entry = await builds.resolve(next.key);
      if (!next.valid()) return 'unchanged';
      if (!entry) return 'incomplete';
      const before = await app.tick();
      const valid = () => {
        if(!next.valid())return false;
        if (!updates) return true;
        try {
          const s=readState(updates.root);
          return s.active==='source'&&!s.pending;
        } catch { return false; }
      };
      if (!before.windows || before.counts.reconnecting || before.counts.switching || !valid()) return 'unchanged';
      const result = await app.replace(workerRuntime(entry, connection, updates), {
        valid, async accept(){if(!valid())throw new WatchInterrupted(); await next.accept();}
      });
      if (result === 'updated') last = next.key;
      else if (result !== 'unchanged') {
        try { await next.reject(); }
        catch (error) { if (error instanceof WatchInterrupted) return 'unchanged'; throw error; }
      }
      return result;
    },
    tick: () => mount(),
    stop: () => app.stop(),
  };
}
