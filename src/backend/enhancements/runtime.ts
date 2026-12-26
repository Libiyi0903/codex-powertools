import type { ComposerReading, Reading } from '../../contracts/desktop-bridge.ts';
import type { EnhancementView } from '../../contracts/enhancement-view.ts';
import type { ExtensionFlags, ExtensionScope } from '../../contracts/enhancements.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { MetricsReader } from '../metrics/metrics-reader.ts';
import { extensionTaskKey, ExtensionTasks } from '../session/extension-tasks.ts';
import { createTaskCenter, type Coverage } from '../task-center/index.ts';
import type { ExtensionPreferences } from './preferences.ts';
import { WaitStatistics } from './wait-statistics.ts';

export type ExtensionOptions = { salt: string; preferences: ExtensionPreferences; home: string; root?: string };
type Bound = { scope: ExtensionScope; center: ReturnType<typeof createTaskCenter>;
  partition?: string;
  summary?: {at:number; count:number; durationMs:number; expires:number} };
type Frame = { input: ComposerReading; reader?: MetricsReader };
type Context = { key: string; panes: number; observed: number };

export class ExtensionRuntime {
  readonly #options: ExtensionOptions;
  readonly #observer: ExtensionTasks;
  readonly #scopes = new Map<string,Bound>();
  readonly #windows = new Map<string,Context>();
  readonly #waits?: WaitStatistics;
  #flags?: ExtensionFlags;
  #resumed = false;
  #revision = -1;
  #generation = -1;
  constructor(options: ExtensionOptions) {
    this.#options = options;
    this.#observer = new ExtensionTasks(options.salt);
    if (options.root) this.#waits = new WaitStatistics(options.root);
  }

  begin(generation: number) {
    const {revision,flags} = this.#options.preferences.state;
    const old = this.#flags;
    // Toggling unrelated enhancements must not reset a running task's timeline.
    if (generation !== this.#generation || !old || old.tasks !== flags.tasks) {
      this.clear();
      this.#resumed = !!old;
    }
    this.#flags = flags;
    this.#revision = revision;
    this.#generation = generation;
    void this.#waits?.prune().catch(() => {});
  }
  #binding(owner: QuotaOwner, now: number) {
    const key = JSON.stringify([owner.binding,owner.member]);
    let context = this.#scopes.get(key);
    if (!context) {
      const scope: ExtensionScope = { version:1, scope:key, generation:this.#generation, now };
      context = {scope, center:createTaskCenter(scope,{resumed:this.#resumed})};
      this.#scopes.set(key,context);
    }
    return context;
  }
  remove(id: string) {
    const previous = this.#windows.get(id);
    this.#observer.remove(id);
    this.#windows.delete(id);
    if (!previous || [...this.#windows.values()].some(w => w.key === previous.key)) return;
    this.#scopes.get(previous.key)?.center.dispose();
    this.#scopes.delete(previous.key);
  }
  clear() {
    this.#observer.clear();
    for (const c of this.#scopes.values()) c.center.dispose();
    this.#scopes.clear();
    this.#windows.clear();
  }
  locate(owner: QuotaOwner, handle: string) {
    const bound = this.#scopes.get(JSON.stringify([owner.binding,owner.member]));
    if (!bound || !this.#options.preferences.state.flags.tasks) return;
    const request = bound.center.resolve({...bound.scope,now:Date.now()},handle);
    return request ? this.#observer.locate(owner, request.key) : undefined;
  }

  sample(id: string, owner: QuotaOwner | undefined, reading: Reading, frames: Frame[], now = Date.now()) {
    const {salt,preferences} = this.#options;
    const {flags,revision} = preferences.state;
    const valid = !!(owner?.member && owner.binding && revision === this.#revision);
    const views = frames.map((): EnhancementView => ({ version:1, flags, verified:valid }));
    if (!valid || !owner || !flags.tasks) {
      this.remove(id);
      return views;
    }
    const key = JSON.stringify([owner.binding,owner.member]);
    if (this.#windows.get(id)?.key !== key) this.remove(id);
    const context = this.#binding(owner, now);
    const scope = {...context.scope,now};
    const proven: ComposerReading[] = [];
    const usage = new Map<string, NonNullable<ReturnType<MetricsReader['turnBreakdown']>>>();
    const owned = new Map<string,string|undefined>();
    const turns = new Map<string,string>();
    for (const {input,reader} of frames) {
      if (!reader || !input.threadId || input.state !== 'identified' ||
          reader.workspace.threadId !== input.threadId || !reader.ownerMatches(salt,owner)) continue;
      const thread = extensionTaskKey(salt,'local',input.threadId);
      owned.set(thread,reader.taskProject());
      proven.push(input);
      const turn = reader.latestTurnId(), totals = turn && reader.turnBreakdown(turn);
      if (turn) {
        const handle = extensionTaskKey(salt,'local',input.threadId,turn);
        turns.set(thread,handle);
        if (totals) usage.set(thread + '/' + handle,totals);
      }
      if (this.#waits && !context.partition) {
        const install = this.#waits.key();
        if (install) context.partition = reader.waitPartition(salt,owner,install);
      }
    }
    this.#windows.set(id, {key, panes:proven.length, observed:now});
    this.#observer.update(id,owner,reading.extensionTasks,proven,now,
      (thread,turn) => usage.get(thread+'/'+turn), thread => owned.has(thread), thread => owned.get(thread), thread => turns.get(thread));
    const peers = [...this.#windows.values()].filter(w => w.key === key && w.observed <= now && now-w.observed <= 30_000);
    const rows = this.#observer.samples(owner,now);
    const coverage: Record<'local'|'dot',Coverage> = {
      local:{status:'unavailable'}, dot:{status:'unavailable'},
    };
    for (const row of rows) {
      row.proof = {...row.proof,binding:{scope:key,generation:scope.generation}, clock:row.source};
      const source = coverage[row.source];
      source.observed = Math.max(source.observed ?? 0,row.observed);
      if (now-row.observed <= 60_000) source.status = 'partial';
    }
    const batch = reading.extensionTasks;
    if (batch?.localConnected && batch.binding === owner.binding && batch.member === owner.member &&
        batch.at <= now && now-batch.at <= 30_000) {
      coverage.local = {status:'partial',observed:batch.at};
    }
    coverage.local.windows = peers.length;
    coverage.local.panes = peers.reduce((n,w)=>n+w.panes,0);
    const result = context.center.update(scope,rows,{flags,recordWaits:!!context.partition,coverage});
    const top = views[0]!;
    top.attention = result.view.sidebarCount;
    if (reading.tracker?.open && reading.tracker.page === 'tasks') top.tasks = result.view;
    if (this.#waits && context.partition) {
      if (result.stats.length) {
        context.summary = undefined;
        void this.#waits.append(context.partition,result.stats,now).then(() => {
          context.summary = undefined;
        }, () => { context.partition = undefined; });
      }
      if (top.tasks) {
        try {
          if (!context.summary || now < context.summary.at || now >= context.summary.expires) {
            context.summary = {at:now,...this.#waits.summary(context.partition,now)};
          }
          const {count,durationMs} = context.summary;
          top.waits = {count,durationMs};
        } catch { context.summary = undefined; }
      }
    }
    return views;
  }
}
