import type { Desktop, Page } from './desktop.ts';
import type { Reading } from './renderer.ts';
import type { Resolution } from './session.ts';
import { MetricsReader } from './metrics-reader.ts';
import type { QuotaMonitor } from './quota.ts';
import { GitController, inside } from './git-controller.ts';
import { setTimeout as delay } from 'node:timers/promises';

type Resolver = (id: string) => Promise<Resolution>;
type WindowStatus = Exclude<Reading['state'], 'identified'> | Resolution['state'] |
  'bound-hidden' | 'quota-only' | 'quota-hidden' | 'switching' | 'reconnecting';
type Cached = { id: string; revision: number; result: Resolution; until: number; misses: number };
type Slot = {
  page: Page; cached?: Cached; reader?: MetricsReader; turns?: number; git?: GitController; busy?: boolean;
  quotaEpoch?: number; hasComposer?: boolean; mirrored?: boolean;
};
export type Summary = { windows: number; counts: Partial<Record<WindowStatus, number>>; mirrored?: number };
const rolloutRetries = [120, 300, 600];

// One slot per desktop target. Never key a binding by folder, title or the
// newest rollout. No path or thread ID leaves the assistant in status output.
export class Companion {
  readonly #desktop: Desktop;
  readonly #resolve: Resolver;
  readonly #quota?: QuotaMonitor;
  readonly #slots = new Map<string, Slot>();
  #closed = false;
  #pending?: Promise<Summary>;
  #wake?: NodeJS.Timeout;
  #wakeAt = Infinity;

  constructor(desktop: Desktop, resolve: Resolver, quota?: QuotaMonitor) {
    this.#desktop = desktop;
    this.#resolve = resolve;
    this.#quota = quota;
  }

  // Coalesce page changes, background completions and bounded catch-up work.
  // A change during an active tick needs one *subsequent* sample.
  requestTick(ms = 16) {
    const due = Date.now() + ms;
    if (this.#closed || due >= this.#wakeAt) return;
    clearTimeout(this.#wake);
    this.#wakeAt = due;
    this.#wake = setTimeout(async () => {
      await this.#pending?.catch(() => {});
      if (this.#closed || this.#wakeAt !== due) return;
      this.#wakeAt = Infinity;
      await this.tick().catch(() => {}); // the regular host poll handles recovery
    }, ms);
    this.#wake.unref();
  }

  async #drop(id: string) {
    const slot = this.#slots.get(id);
    this.#slots.delete(id);
    if (slot) {
      // A replacement document may miss sign-out notifications while the
      // isolated world is gone. Losing a background utility page is harmless.
      if (!this.#closed && slot.hasComposer && ![...this.#slots.values()].some(other => other.hasComposer)) {
        this.#quota?.clear();
      }
      await slot.git?.stop();
      await slot.page.dispose().catch(() => {});
    }
  }

  async #unbind(slot: Slot) {
    slot.reader = undefined;
    slot.turns = undefined;
    const git = slot.git;
    slot.git = undefined;
    await git?.stop();
  }

  #controller(slot: Slot, reader: MetricsReader, revision: number) {
    const { threadId, rollout, cwd } = reader.workspace;
    return new GitController(async (seq, root) => {
      const current = () => !this.#closed && slot.reader === reader && slot.cached?.revision === revision;
      if (!current() || !slot.page.validGit) return false;
      const match = await this.#resolve(threadId);
      if (match.state !== 'bound' || match.workspace.rollout !== rollout || match.workspace.cwd !== cwd ||
          match.workspace.threadId !== threadId || !current()) return false;
      if (root) {
        for (const other of this.#slots.values()) {
          if (other === slot || !other.reader) continue;
          const activity = other.reader.activity();
          if (other.git?.root !== root && (!activity.cwd || !inside(root, activity.cwd))) continue;
          if (other.busy || activity.task !== 'idle' || !await other.reader.isCurrent()) {
            return '另一窗口正在使用该工作区，或无法确认它是否空闲';
          }
        }
      }
      if (!await slot.page.validGit(threadId, revision, seq, !!root)) return false;
      return (!root || await reader.isCurrent()) && current();
    });
  }

  async #sync(id: string): Promise<WindowStatus> {
    try {
      let slot = this.#slots.get(id);
      if (!slot) {
        const page = await this.#desktop.attach(id);
        if (this.#closed) { await page.dispose(); return 'switching'; }
        slot = { page };
        this.#slots.set(id, slot);
      }
      const { state, revision, threadId, refreshQuota, gitAction, composerBusy, quotaEpoch, quotaSnapshot, quotaOwner } = await slot.page.sample();
      const current = () => !this.#closed && this.#slots.get(id) === slot;
      if (!current()) return 'switching';
      this.#quota?.observe?.((slot.quotaEpoch ?? 0) !== (quotaEpoch ?? 0), quotaSnapshot, quotaOwner);
      slot.quotaEpoch = quotaEpoch;
      const mirrored = slot.mirrored;
      slot.mirrored = false;
      if (state === 'identified' || state === 'no-thread') slot.hasComposer = true;
      if (state !== 'identified' || !threadId) {
        slot.cached = undefined;
        await this.#unbind(slot);
        // A single draft composer can show account limits without resolving
        // a session, reading a rollout or starting a Git controller.
        if (state === 'no-thread' && threadId === null && this.#quota) {
          if (!current()) return 'switching';
          const rendered = await slot.page.present({
            revision, threadId, label: null, quotaEpoch, quota: this.#quota.sample(refreshQuota === true, false, mirrored),
            quotaGeneration: this.#quota.generation, canMirror: this.#quota.canMirror?.(),
          });
          if (!current() || !rendered.accepted) return 'switching';
          slot.mirrored = rendered.mirrored;
          return rendered.visible ? 'quota-only' : 'quota-hidden';
        }
        return state === 'identified' ? 'no-thread' : state;
      }
      const cache = slot.cached;
      if (cache?.id !== threadId || cache?.revision !== revision) await this.#unbind(slot);
      if (!cache || cache.id !== threadId || cache.revision !== revision || cache.until <= Date.now()) {
        slot.cached = undefined;
        const result = await this.#resolve(threadId);
        if (!current()) return 'switching';
        if (result.state === 'bound' && result.workspace.threadId !== threadId) throw new Error('Wrong session');
        // A new thread can be visible just before its file or header exists.
        const misses = result.state === 'not-found' || result.state === 'invalid-meta'
          ? 1 + (cache?.id === threadId && cache.revision === revision ? cache.misses : 0) : 0;
        const retry = rolloutRetries[misses - 1];
        slot.cached = {
          id: threadId, revision, result, misses,
          until: Date.now() + (result.state === 'bound' ? 15000 : retry ?? 2000),
        };
      }
      const { result, misses, until } = slot.cached!;
      if (misses && misses <= rolloutRetries.length) this.requestTick(Math.max(1, until - Date.now()));
      if (result.state !== 'bound') await this.#unbind(slot);
      else if (slot.reader?.workspace.rollout !== result.workspace.rollout ||
               slot.reader.workspace.cwd !== result.workspace.cwd) {
        await this.#unbind(slot);
        if (!current()) return 'switching';
        slot.reader = new MetricsReader(result.workspace);
        this.#quota?.sample(refreshQuota === true, false, mirrored); // preserve a click during first binding
      }
      const metrics = await slot.reader?.readBurst(current);
      if (!current()) return 'switching';
      if (metrics === 'loading') this.requestTick(30);
      if (metrics === 'unavailable') {
        slot.cached = undefined;
        await this.#unbind(slot);
      }
      if (slot.reader && slot.page.validGit && current()) {
        const first = !slot.git;
        slot.busy = composerBusy !== false;
        slot.git ??= this.#controller(slot, slot.reader, revision);
        slot.git.sample({ ...slot.reader.activity(), busy: slot.busy }, gitAction);
        // Publish metrics without waiting for Git discovery on navigation.
        if (first || gitAction) {
          const git = slot.git;
          const done = git.settled();
          if (gitAction) await Promise.race([done, delay(280, undefined, { ref: false })]);
          if (first || git.view()?.waiting) void done.then(() => {
            if (current() && slot.git === git) this.requestTick();
          });
        }
      }
      if (!current()) return 'switching';
      const turns = typeof metrics === 'object' ? metrics.turns : undefined;
      const completed = turns !== undefined && slot.turns !== undefined && turns > slot.turns;
      if (turns !== undefined) slot.turns = turns;
      // The first ID can precede the rollout or its complete header.
      const awaitingRollout = result.state === 'not-found' ||
        (result.state === 'invalid-meta' && misses <= rolloutRetries.length);
      const rendered = await slot.page.present({
        revision, threadId, label: result.state === 'bound' ? result.workspace.label : null, metrics, quotaEpoch,
        quota: result.state === 'bound' || awaitingRollout ? this.#quota?.sample(refreshQuota === true, completed, mirrored) : undefined,
        quotaGeneration: this.#quota?.generation, canMirror: this.#quota?.canMirror?.(),
        git: slot.git?.view(),
      });
      if (!current() || !rendered.accepted) {
        slot.cached = undefined;
        await this.#unbind(slot);
        return 'switching';
      }
      slot.mirrored = rendered.mirrored;
      return result.state === 'bound' && !rendered.visible ? 'bound-hidden' : result.state;
    } catch {
      await this.#drop(id);
      return 'reconnecting';
    }
  }

  async #tick(): Promise<Summary> {
    const ids = new Set(await this.#desktop.list());
    if (this.#closed) return { windows: 0, counts: {} };
    await Promise.all([...this.#slots.keys()].filter(id => !ids.has(id)).map(id => this.#drop(id)));
    const states = await Promise.all([...ids].map(id => this.#sync(id)));
    const counts: Summary['counts'] = {};
    for (const state of states) counts[state] = (counts[state] ?? 0) + 1;
    // Drafts and bound sessions share the account and its in-flight lookup.
    if (!ids.size) this.#quota?.clear();
    const mirrored = [...this.#slots.values()].filter(slot => slot.mirrored).length;
    return { windows: ids.size, counts, ...(mirrored ? { mirrored } : {}) };
  }

  tick(): Promise<Summary> {
    if (this.#closed) throw new Error('Assistant stopped');
    this.#pending ??= this.#tick().finally(() => { this.#pending = undefined; });
    return this.#pending;
  }

  // A host health check must see the page as of the request, not the
  // pre-navigation sample of an already running background update.
  async poll() {
    await this.#pending;
    return this.tick();
  }

  async stop() {
    this.#closed = true;
    clearTimeout(this.#wake);
    this.#quota?.clear();
    await Promise.all([...this.#slots.keys()].map(id => this.#drop(id)));
  }
}
