import type { Desktop, Page } from '../../contracts/desktop-bridge.ts';
import type { TaskReading } from '../../contracts/desktop-task.ts';
import type { Reading, RenderResult } from '../../contracts/desktop-bridge.ts';
import type { Resolution } from '../../adapters/local-session/thread-index.ts';
import { MetricsReader } from '../metrics/metrics-reader.ts';
import { personalState, preview } from '../quota/personal-reset.ts';
import type { QuotaMonitor } from '../quota/quota-controller.ts';
import type { QuotaOwner, QuotaStatus } from '../../contracts/quota.ts';
import { cacheReading } from '../quota/quota-controller.ts';
import type { ResetRadar } from '../reset-radar/radar-controller.ts';
import type { DashboardView } from '../../contracts/dashboard.ts';
import type { MaintenanceAction, MaintenanceBridge } from '../../contracts/maintenance.ts';
import type { UsageReader } from '../../contracts/account-usage.ts';
import { UsageSession } from '../overview/account-usage-session.ts';
import { LocalSession } from '../overview/local-usage-controller.ts';
import type { LocalSource } from '../overview/local-usage-controller.ts';
import { GitController, inside } from '../git/git-controller.ts';
import { setTimeout as delay } from 'node:timers/promises';

type Resolver = (id: string) => Promise<Resolution>;
type TrackerRadar = Pick<ResetRadar, 'tick' | 'view' | 'refresh' | 'stop'>;
type WindowStatus = Exclude<Reading['state'], 'identified'> | Resolution['state'] |
  'bound-hidden' | 'bound-covered' | 'quota-only' | 'quota-hidden' | 'switching' | 'reconnecting';
type Cached = { id: string; revision: number; result: Resolution; until: number; misses: number };
type Slot = {
  page: Page; cached?: Cached; reader?: MetricsReader; turns?: number; git?: GitController;
  suspended?: { cwd: string; root?: string };
  quotaEpoch?: number; owner?: QuotaOwner; checking?: boolean; quotaEligible?: boolean; mirrored?: boolean;
  trackerSerial?: number; radarEligible?: boolean; desktopOwner?: 'account' | 'subscription';
  coldUsage?: ReturnType<typeof cacheReading>; cacheShown?: boolean; cacheSubscribed?: boolean; cacheReceived?: boolean;
  cacheAt?: number; cacheChanges?: number; cacheCurrent?: boolean; cacheLocal?: boolean;
  cacheWait?: Reading['cacheWait'];
  readings?: RenderResult['readings'];
};
export type Summary = {
  windows: number; counts: Partial<Record<WindowStatus, number>>; mirrored?: number; quotaCache?: number;
  cacheMatched?: number;
  cacheSubscribed?: number; cacheReceived?: number; cacheCurrent?: number; cacheLocal?: number; cacheChanges?: number;
  cacheWait?: Reading['cacheWait'];
  readings?: { context: number; speed: number };
};
const rolloutRetries = [120, 300, 600];
// A history edit can replace the active file without changing the page or thread.
const rolloutRecheckMs = 2000;

// One slot per desktop target. Never key a binding by folder, title or the
// newest rollout. No path or thread ID leaves the assistant in status output.
export class Companion {
  readonly #desktop: Desktop;
  readonly #resolve: Resolver;
  readonly #verifyWorkspace?: (workspace: MetricsReader['workspace']) => Promise<boolean>;
  readonly #verifyTurn?: (workspace: MetricsReader['workspace'], turn: string, bytes: number) => Promise<boolean>;
  readonly #quota?: QuotaMonitor;
  readonly #radar?: TrackerRadar;
  readonly #usage?: UsageSession;
  readonly #local?: LocalSession;
  readonly #maintenance?: MaintenanceBridge;
  #activeQuota = false;
  // A retired first lookup can only be replaced with fresh subscription evidence.
  #initial?: { id: string; workspace?: string; member?: string; pending?: boolean; subscribed?: boolean } | null;
  #lastEvent?: number;
  #lastSync?: number;
  #eventGeneration?: number;
  #knownEvents = new Set<string>();
  readonly #slots = new Map<string, Slot>();
  #closed = false;
  #pending?: Promise<Summary>;
  #wake?: NodeJS.Timeout;
  #wakeAt = Infinity;

  constructor(desktop: Desktop, resolve: Resolver, quota?: QuotaMonitor,
      radar?: TrackerRadar, usage?: UsageReader, local?: LocalSource,
      verifyWorkspace?: (workspace: MetricsReader['workspace']) => Promise<boolean>,
      verifyTurn?: (workspace: MetricsReader['workspace'], turn: string, bytes: number) => Promise<boolean>,
      maintenance?: MaintenanceBridge) {
    this.#desktop = desktop;
    this.#maintenance = maintenance;
    this.#resolve = resolve;
    this.#verifyWorkspace = verifyWorkspace;
    this.#verifyTurn = verifyTurn;
    this.#quota = quota;
    this.#radar = radar;
    if (usage) this.#usage = new UsageSession(usage, () => this.requestTick());
    if (local) this.#local = new LocalSession(local, () => this.requestTick());
  }

  #allowed(slot: Slot) {
    return !slot.checking && (this.#quota?.permits?.(slot.owner) ?? true);
  }

  #retireInitial() {
    if (this.#initial?.pending && !this.#closed) this.#quota?.clear();
    this.#initial = null;
  }

  // Only the public source receives the refresh action. It never
  // sees a quota, window identifier, session, path or credential.
  #track(slot: Slot, tracker: Reading['tracker']) {
    const action = tracker?.action;
    if (tracker?.open && tracker.page === 'settings' && typeof action === 'string' && action.startsWith('pt:')) {
      this.#maintenance?.dispatch(action as MaintenanceAction);
    }
    if (action === 'refresh') this.#radar?.refresh();
    if (!tracker?.open || (this.#local && !tracker.workspace)) slot.trackerSerial = undefined;
    if (slot.radarEligible) this.#radar?.tick(false, !tracker?.open || tracker.page !== 'radar');
    // Both tabs consume the existing quota snapshot. Only explicit account
    // verification may ask for credit details outside the regular schedule.
    if (tracker?.open && this.#allowed(slot) && action === 'verify') {
      this.#quota?.personal?.('manual', slot.mirrored);
    }
  }

  // Observe the public history once per poll, including when all panels are
  // closed. A restored snapshot or a newly eligible account starts a baseline.
  #execution() {
    if (this.#eventGeneration !== this.#quota?.generation) {
      this.#eventGeneration = this.#quota?.generation;
      this.#lastSync = this.#lastEvent = undefined;
      this.#knownEvents.clear();
    }
    const radar = this.#radar?.view();
    const latest = radar?.history[0];
    if (radar?.source !== 'primary' || !radar.complete || radar.stale || radar.loading ||
        radar.error || latest?.source !== 'primary') return false;
    const event = this.#lastEvent !== undefined && latest.at > this.#lastEvent &&
      !this.#knownEvents.has(latest.id) && (latest.kind === 'regular' || latest.kind === 'banked') &&
      (this.#lastSync === undefined || latest.at >= this.#lastSync);
    for (const item of radar.history) this.#knownEvents.add(item.id);
    this.#lastEvent = Math.max(this.#lastEvent ?? 0, latest.at);
    this.#lastSync = radar.updatedAt ?? this.#lastSync;
    return event;
  }

  // The public archive has its own revision and can be installed before login.
  #preload(tracker: Reading['tracker'], revision?: number) {
    if (tracker?.open) return;
    const data = this.#radar?.view();
    if (data && data.revision !== revision && (!data.loading || revision === undefined)) return data;
  }

  // Construct both surfaces synchronously after the final metadata check.
  // Never authorize a slot with the worker-wide generation alone.
  #account(slot: Slot, tracker: Reading['tracker'], sampled?: DashboardView['quota'],
      waiting: 'loading' | QuotaStatus = 'identity') {
    const radar = tracker?.open ? this.#radar?.view() : undefined;
    const allowed = !!slot.quotaEligible && this.#allowed(slot);
    const account = allowed && (tracker?.open || this.#quota?.permits) ? this.#quota?.tracker?.() : undefined;
    const quota = allowed ? account?.quota ?? sampled ?? this.#quota?.current?.() ?? { state: 'unavailable' as const } :
      this.#quota?.generation === 0 && slot.coldUsage ? slot.coldUsage : { state: waiting };
    const personal = allowed ? account?.personal ?? (tracker?.open ? this.#quota?.personal?.() : undefined) :
      personalState(waiting);
    this.#usage?.observe(this.#quota?.generation ?? 0);
    this.#local?.observe(this.#quota?.generation ?? 0);
    let local: Pick<DashboardView, 'local' | 'localRevision'> | undefined =
      this.#local?.withdrawal(tracker?.localRevision);
    let workspace: Pick<DashboardView, 'usage' | 'usageRevision'> | undefined =
      this.#usage?.withdrawal(tracker?.usageRevision);
    if (tracker?.open && (tracker.page === 'overview' || tracker.action === 'usage' || tracker.action === 'local')) {
      // A recovered CLI identity may restore the quota rings. Usage has no
      // owner in its response and requires independent desktop evidence.
      if (!slot.desktopOwner || !slot.owner?.member || !allowed || !this.#quota?.permits?.(slot.owner)) {
        workspace = { usage: { state: slot.checking ? 'loading' : 'identity' } };
        if (this.#local) local = { local: { state: slot.checking ? 'loading' : 'identity' } };
      } else if (quota.state === 'identity' || quota.state === 'signed-out' || quota.state === 'unsupported') {
        workspace = { usage: { state: quota.state } };
        if (this.#local) local = { local: { state: 'identity' } };
      } else {
        const reset = quota.state === 'ready' ? quota.windows.find(w => w.minutes === 10080)?.resetsAt : null;
        if (tracker.page === 'overview' || tracker.action === 'local') {
          local = this.#local?.snapshot(slot.owner, tracker.localRevision, tracker.action === 'local',
            reset ? reset * 1000 : undefined);
        }
        // With local records available, only read daily usage when that source is selected.
        if ((tracker.page === 'overview' && (!this.#local || tracker.workspace)) || tracker.action === 'usage') {
          workspace = this.#usage?.snapshot(slot.owner, tracker.usageRevision,
            slot.trackerSerial !== tracker.serial, tracker.action === 'usage') ?? { usage: { state: 'unavailable' } };
          slot.trackerSerial = tracker.serial;
        }
      }
    }
    return {
      quota: sampled ? quota : undefined,
      quotaGeneration: this.#quota?.generation, canMirror: allowed && this.#quota?.canMirror?.(),
      personalPreview: allowed && personal && this.#quota?.permits &&
        !['idle', 'identity', 'signed-out', 'unsupported'].includes(personal.state) ? preview(personal) : undefined,
      tracker: tracker?.open ? {
        serial: tracker.serial, ...workspace, ...local,
        ...(tracker.page === 'settings' ? { settings: this.#maintenance?.view() } : {}),
        radar: radar?.revision === tracker.radarRevision ? undefined : radar, quota, personal,
      } : undefined,
    };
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
      if (id === this.#initial?.id) this.#retireInitial();
      // Losing the last trusted document can hide a logout, even when a
      // replacement target attaches in the same poll.
      if (!this.#closed && this.#activeQuota && slot.quotaEligible && this.#allowed(slot) &&
          ![...this.#slots.values()].some(other => other.quotaEligible && this.#allowed(other))) {
        this.#quota?.clear();
        this.#activeQuota = false;
      }
      await slot.reader?.close();
      await slot.git?.stop();
      await slot.page.dispose().catch(() => {});
    }
  }

  async #unbind(slot: Slot, protectWorkspace = false) {
    // The page no longer tracks the conversation, so another window cannot
    // confirm this worktree is idle. Keep only the last known paths.
    if (!protectWorkspace) slot.suspended = undefined;
    else if (slot.reader) slot.suspended = { cwd: slot.reader.activity().cwd, root: slot.git?.root };
    const reader = slot.reader;
    slot.reader = undefined;
    slot.turns = undefined;
    const git = slot.git;
    slot.git = undefined;
    await reader?.close();
    await git?.stop();
  }

  async #confirmedEnd(reader: MetricsReader, status?: TaskReading | null) {
    if (status?.task !== 'unknown' || status.historyTurn === undefined || !this.#verifyWorkspace || !this.#verifyTurn) return false;
    const end = reader.idleEnd();
    if (!end || (status.historyTurn !== null && status.historyTurn !== end.turn)) return false;
    return await this.#verifyWorkspace(reader.workspace) &&
      await this.#verifyTurn(reader.workspace, end.turn, end.bytes) && await reader.isCurrent();
  }

  #controller(slot: Slot, reader: MetricsReader, revision: number) {
    const { threadId, rollout, cwd } = reader.workspace;
    return new GitController(async (seq, root, taskEpoch) => {
      const current = () => !this.#closed && slot.reader === reader && slot.cached?.revision === revision;
      if (!current() || !slot.page.validGit) return false;
      const match = await this.#resolve(threadId);
      if (match.state !== 'bound' || match.workspace.rollout !== rollout || match.workspace.cwd !== cwd ||
          match.workspace.threadId !== threadId || !current()) return false;
      let historyVerified = false;
      if (root) {
        for (const other of this.#slots.values()) {
          if (other === slot) continue;
          const activity = other.reader?.activity();
          const cwd = activity?.cwd ?? other.suspended?.cwd;
          if ((other.git?.root ?? other.suspended?.root) !== root && (!cwd || !inside(root, cwd))) continue;
          const otherReader = other.reader, otherRevision = other.cached?.revision;
          const status = otherReader && otherRevision !== undefined ?
            await other.page.taskStatus?.(otherReader.workspace.threadId, otherRevision) : null;
          if (!otherReader || activity?.latestTask !== 'idle' ||
              (status?.task === 'idle' && this.#verifyWorkspace && !await this.#verifyWorkspace(otherReader.workspace)) ||
              (status?.task !== 'idle' && !await this.#confirmedEnd(otherReader, status)) ||
              !await otherReader.isCurrent() || other.reader !== otherReader) {
            return '另一窗口正在使用该工作区，或无法确认它是否空闲';
          }
        }
        if (taskEpoch === undefined || reader.activity().latestTask !== 'idle') return false;
        const status = await slot.page.taskStatus?.(threadId, revision);
        if (status?.epoch !== taskEpoch) return false;
        if (status.task === 'idle') {
          if (this.#verifyWorkspace && !await this.#verifyWorkspace(reader.workspace)) return '无法核对当前会话索引';
          if (!await reader.isCurrent()) return false;
        } else {
          historyVerified = await this.#confirmedEnd(reader, status);
          if (!historyVerified) return false;
        }
      }
      return await slot.page.validGit(threadId, revision, seq, taskEpoch, historyVerified) && current();
    });
  }

  async #readPage(id: string) {
    let slot = this.#slots.get(id);
    if (!slot) {
      const page = await this.#desktop.attach(id);
      if (this.#closed) { await page.dispose(); return; }
      slot = { page };
      this.#slots.set(id, slot);
    }
    return { slot, reading: await slot.page.sample() };
  }

  async #sync(id: string, soleCandidate: boolean, preloaded?: { slot: Slot; reading: Reading }): Promise<WindowStatus> {
    try {
      const page = preloaded ?? await this.#readPage(id);
      if (!page) return 'switching';
      const { slot } = page;
      const { revision, quotaEpoch, quotaSnapshot, quotaOwner, checkingOwner, ownerRevision, usageCache,
        tracker, radarRevision, radarAvailable } = page.reading;
      // During a handover a renderer may still send composer fields alongside
      // an open page. Never let those fields drive a lookup or a quota refresh.
      const { state, threadId: portalId, pending, refreshQuota, gitAction, desktopTask }: Reading =
        tracker?.open ? { state: 'no-composer', threadId: null, revision } : page.reading;
      const hint = state === 'no-thread' && portalId === null ? pending : undefined;
      const threadId = hint?.threadId ?? portalId;
      const current = () => !this.#closed && this.#slots.get(id) === slot;
      if (!current()) return 'switching';
      // A workspace-only reply cannot identify a member, but a mismatch
      // is enough to withdraw a previous assignment immediately.
      const cached = usageCache && cacheReading(usageCache, Date.now());
      slot.cacheSubscribed = page.reading.cacheSubscribed;
      slot.cacheReceived = !!usageCache;
      slot.cacheWait = page.reading.cacheWait;
      slot.cacheCurrent = !!cached;
      slot.cacheLocal = false;
      if (cached) {
        if (slot.cacheAt && cached.checkedAt > slot.cacheAt) slot.cacheChanges = (slot.cacheChanges ?? 0) + 1;
        slot.cacheAt = cached.checkedAt;
      }
      // A current cache key can contradict a recovered CLI owner. It
      // cannot grant that owner or overrule a fresh desktop login.
      const observed = usageCache ?? page.reading.cacheOwner;
      const conflict = !quotaOwner && slot.owner && (
        (quotaSnapshot && (slot.owner.binding !== quotaSnapshot.binding ||
          (quotaSnapshot.member && slot.owner.member !== quotaSnapshot.member))) ||
        (slot.desktopOwner !== 'account' && (cached || slot.desktopOwner === 'subscription') && observed &&
          (slot.owner.binding !== observed.binding || slot.owner.member !== observed.member)));
      // During a native account/read digest #allowed blocks this document
      // synchronously. A successful recheck of the same keys is not a login
      // change or permission to retry a failed usage request.
      const lostOwner = slot.checking && !checkingOwner && !quotaOwner;
      const changed = !!conflict || (slot.quotaEpoch ?? 0) !== (quotaEpoch ?? 0) || !!lostOwner;
      if (changed) {
        slot.owner = undefined;
        slot.trackerSerial = undefined;
        slot.desktopOwner = undefined;
        slot.mirrored = false;
      }
      slot.checking = checkingOwner;
      slot.quotaEpoch = quotaEpoch;
      if (quotaOwner && !checkingOwner) {
        if (quotaOwner.binding !== slot.owner?.binding || quotaOwner.member !== slot.owner?.member) {
          slot.trackerSerial = undefined;
        }
        slot.owner = quotaOwner;
        slot.desktopOwner = 'account';
      }
      const chat = state === 'identified' || state === 'no-thread' || !!tracker?.open;
      slot.radarEligible = chat || !!radarAvailable;
      const eligible = chat || (!!radarAvailable && !!slot.owner);
      const entering = eligible && !slot.quotaEligible;
      const clearPage = slot.quotaEligible && !eligible;
      slot.quotaEligible = eligible;
      // Startup can enumerate zero pages, lose a target, or see a config
      // rewrite before login settles. Never re-enable unscoped CLI recovery.
      const live = cached && slot.cacheSubscribed ? usageCache : undefined;
      if (this.#initial === null && soleCandidate && eligible && !slot.owner &&
          !changed && !checkingOwner && live && this.#quota?.canRebind?.(live) &&
          (!quotaSnapshot || quotaSnapshot.binding === live.binding)) {
        this.#initial = { id, subscribed: true, workspace: live.binding, member: live.member };
      }
      let waiting: 'loading' | QuotaStatus = 'identity';
      const initial = this.#initial;
      slot.coldUsage = undefined;
      slot.cacheShown = false;
      if (initial?.id === id && this.#quota?.recover) {
        // A first, complete account reply can take over a still-pending
        // lookup. observe() pins its member before the result can be used.
        if (quotaOwner?.member && !changed && !checkingOwner && eligible && quotaEpoch === 0 &&
            ownerRevision === 1 && (!initial.workspace || initial.workspace === quotaOwner.binding) &&
            (!quotaSnapshot || quotaSnapshot.binding === quotaOwner.binding)) {
          this.#initial = null;
        } else if (changed || quotaOwner || checkingOwner || clearPage ||
            (initial.subscribed ? !live : quotaEpoch !== 0 || ownerRevision !== 0) ||
            (quotaSnapshot && initial.workspace && quotaSnapshot.binding !== initial.workspace) ||
            (cached && usageCache && ((initial.member && initial.member !== usageCache.member) ||
              (initial.workspace && initial.workspace !== usageCache.binding) ||
              (quotaSnapshot && quotaSnapshot.binding !== usageCache.binding)))) {
          this.#retireInitial();
        } else {
          if (quotaSnapshot) initial.workspace = quotaSnapshot.binding;
          if (cached && usageCache) {
            initial.workspace = usageCache.binding;
            initial.member = usageCache.member;
          }
          if (eligible) {
            initial.pending = true;
            const result = this.#quota.recover(refreshQuota === true || tracker?.action === 'verify',
              initial.workspace, initial.member, live);
            waiting = result.state;
            if (result.owner) {
              slot.owner = result.owner;
              this.#initial = null;
            } else if (waiting === 'identity' && !result.retryable) this.#retireInitial();
            else if (!initial.subscribed && cached && waiting !== 'signed-out' && waiting !== 'unsupported') {
              // Pristine single document only. Never grant the cache's key
              // to the tracker, the usage reader or another page.
              slot.coldUsage = { ...cached, refreshing: waiting === 'loading' };
              slot.cacheLocal = true;
            }
          }
        }
      }
      const report = checkingOwner ? undefined : quotaOwner ?? (entering ? slot.owner : undefined);
      if (changed || (eligible && (report || this.#allowed(slot)))) {
        // Never let a stale page forward a workspace-only native response
        // into a different member's quota, even when both share the team.
        const snapshot = !checkingOwner && slot.owner?.member && quotaSnapshot?.member === slot.owner.member
          ? quotaSnapshot : undefined;
        this.#quota?.observe?.(changed, snapshot, report);
      }
      const matching = !changed && eligible && observed && this.#allowed(slot) &&
        slot.owner?.member === observed.member && slot.owner?.binding === observed.binding;
      if (matching && usageCache) this.#quota?.observeCache?.(usageCache);
      // After a late attach only the current document's live subscription
      // can corroborate the recovered pair. Its balance has a separate TTL.
      if (!checkingOwner && slot.desktopOwner !== 'account') {
        slot.desktopOwner = matching && slot.cacheSubscribed ? 'subscription' : undefined;
      }
      const mirrored = slot.mirrored;
      const sample = (completed = false) => this.#allowed(slot) ?
        this.#quota?.sample(refreshQuota === true, completed, mirrored) : { state: 'identity' as const };
      if (eligible && this.#allowed(slot)) this.#activeQuota = true;
      this.#track(slot, tracker);
      slot.mirrored = false;
      slot.readings = undefined;
      if ((!hint && state !== 'identified') || !threadId) {
        slot.cached = undefined;
        await this.#unbind(slot, tracker?.open);
        // A single draft composer can show account limits without resolving
        // a session, reading a rollout or starting a Git controller.
        const draft = state === 'no-thread' && threadId === null && !!(this.#quota || this.#radar);
        const publicRadar = slot.radarEligible || radarRevision !== undefined ?
          this.#preload(tracker, radarRevision) : undefined;
        if (draft || tracker?.open || publicRadar || clearPage || (eligible && this.#quota?.permits)) {
          if (!current()) return 'switching';
          const sampled = draft ? sample() : undefined;
          const rendered = await slot.page.present({
            revision, threadId: portalId, label: null, quotaEpoch, ownerRevision, publicRadar,
            ...this.#account(slot, tracker, sampled, waiting),
          });
          if (!current() || !rendered.accepted) return 'switching';
          slot.mirrored = rendered.mirrored;
          slot.cacheShown = rendered.cacheShown;
          if (draft) return rendered.visible ? 'quota-only' : 'quota-hidden';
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
          until: Date.now() + (retry ?? rolloutRecheckMs),
        };
      }
      const { result, misses, until } = slot.cached!;
      if (misses && misses <= rolloutRetries.length) this.requestTick(Math.max(1, until - Date.now()));
      if (result.state !== 'bound') await this.#unbind(slot, true);
      else if (slot.reader?.workspace.rollout !== result.workspace.rollout ||
               slot.reader.workspace.cwd !== result.workspace.cwd ||
               slot.reader.workspace.historyIncomplete !== result.workspace.historyIncomplete ||
               JSON.stringify(slot.reader.workspace.history) !== JSON.stringify(result.workspace.history)) {
        await this.#unbind(slot);
        if (!current()) return 'switching';
        slot.reader = new MetricsReader(result.workspace);
        sample(); // preserve a click during first binding
      }
      const metrics = await slot.reader?.readBurst(current);
      if (!current()) return 'switching';
      if (metrics === 'loading') this.requestTick(30);
      if (metrics === 'unavailable') {
        slot.cached = undefined;
        await this.#unbind(slot);
      }
      // A pending composer never authorizes workspace controls. Reject
      // stale rows and incomplete rollouts before sending anything to the UI.
      const verified = !hint || (typeof metrics === 'object' && slot.reader?.matchesTurn(hint.turnId));
      if (!hint && slot.reader && slot.page.validGit && current()) {
        const first = !slot.git;
        slot.git ??= this.#controller(slot, slot.reader, revision);
        const { latestTask, cwd, roots, generation, epoch } = slot.reader.activity();
        const checking = gitAction ? gitAction.kind !== 'open' && gitAction.kind !== 'close' : slot.git.menuOpen;
        const task = latestTask === 'busy' || desktopTask?.task === 'busy' ? 'busy' :
          latestTask === 'idle' && (desktopTask?.task === 'idle' ||
            (checking && await this.#confirmedEnd(slot.reader, desktopTask))) ? 'idle' : 'unknown';
        if (!current()) return 'switching';
        slot.git.sample({ cwd, roots, generation, epoch, task, desktopEpoch: desktopTask?.epoch ?? -1 }, gitAction);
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
      const turns = verified && typeof metrics === 'object' ? metrics.turns : undefined;
      const completed = turns !== undefined && slot.turns !== undefined && turns > slot.turns;
      if (turns !== undefined) slot.turns = turns;
      // The first ID can precede the rollout or its complete header.
      const awaitingRollout = result.state === 'not-found' ||
        (result.state === 'invalid-meta' && misses <= rolloutRetries.length);
      const sampled = hint || result.state === 'bound' || awaitingRollout ? sample(completed) : undefined;
      const rendered = await slot.page.present({
        revision, threadId: portalId, label: !hint && result.state === 'bound' ? result.workspace.label : null,
        publicRadar: this.#preload(tracker, radarRevision),
        verifiedTurn: verified ? hint?.turnId : undefined, metrics: verified ? metrics : undefined, quotaEpoch,
        ownerRevision, ...this.#account(slot, tracker, sampled, waiting),
        git: hint ? undefined : slot.git?.view(),
      });
      if (!current() || !rendered.accepted) {
        slot.cached = undefined;
        await this.#unbind(slot, true);
        return 'switching';
      }
      slot.mirrored = rendered.mirrored;
      slot.cacheShown = rendered.cacheShown;
      slot.readings = rendered.readings;
      if (!verified) return rendered.visible ? 'quota-only' : 'quota-hidden';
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
    // A utility page can coexist with the only chat at hot attach. Sample
    // each target just once and recheck ambiguity before claiming a pending
    // read. An unreadable page, a sidebar or any account signal counts.
    const targets = [...ids];
    const needsCandidate = this.#initial !== null || !this.#activeQuota;
    const pages = needsCandidate && this.#quota?.recover && ids.size > 1
      ? await Promise.all(targets.map(id => this.#readPage(id).catch(async () => { await this.#drop(id); })))
      : undefined;
    const candidates = pages ? targets.filter((_, i) => {
      const r = pages[i]?.reading;
      return !r || r.state !== 'no-composer' || r.radarAvailable || r.tracker?.open || r.quotaEpoch ||
        r.checkingOwner || r.ownerRevision || r.quotaOwner || r.quotaSnapshot || r.cacheOwner || r.usageCache;
    }) : targets;
    const only = candidates.length === 1 ? candidates[0] : undefined;
    if (this.#initial === undefined) this.#initial = only ? { id: only } : null;
    else if (this.#initial && this.#initial.id !== only) this.#retireInitial();
    const states = await Promise.all(targets.map((id, i) => {
      const page = pages?.[i];
      return pages && !page ? 'reconnecting' as const : this.#sync(id, id === only, page || undefined);
    }));
    const counts: Summary['counts'] = {};
    for (const state of states) counts[state] = (counts[state] ?? 0) + 1;
    // Drafts and bound sessions share the account and its in-flight lookup.
    const slots = [...this.#slots.values()];
    // Require fresh page evidence after a conflict, including A -> B -> A.
    for (const slot of slots) {
      if (slot.owner && !slot.checking && !this.#allowed(slot) && slot.quotaEligible) {
        slot.owner = undefined;
        slot.desktopOwner = undefined;
        slot.trackerSerial = undefined;
        slot.mirrored = false;
      }
    }
    const eligible = slots.filter(slot => slot.quotaEligible && this.#allowed(slot));
    const checking = slots.some(slot => slot.checking && slot.desktopOwner && slot.quotaEligible &&
      this.#quota?.permits?.(slot.owner));
    this.#usage?.observe(this.#quota?.generation ?? 0);
    this.#local?.observe(this.#quota?.generation ?? 0);
    if (!checking && !eligible.some(slot => slot.desktopOwner)) {
      // Read workspace usage again when the document proves its owner again.
      // A failed read still requires an explicit refresh.
      if (this.#usage?.active) for (const slot of eligible) slot.trackerSerial = undefined;
      this.#usage?.clear();
      this.#local?.clear();
    }
    if (!this.#closed && eligible.length) {
      const event = this.#execution();
      const mirrored = eligible.some(slot => slot.mirrored);
      if (this.#quota?.background) this.#quota.background(event, mirrored);
      else if (event) this.#quota?.personal?.('event', mirrored);
    } else if (!this.#closed && !checking && this.#activeQuota) {
      this.#activeQuota = false;
      this.#quota?.clear();
      this.#lastSync = this.#lastEvent = undefined;
      this.#knownEvents.clear();
    }
    if (!slots.some(slot => slot.radarEligible)) {
      this.#radar?.stop();
      this.#lastEvent = undefined;
      this.#knownEvents.clear();
    }
    const mirrored = slots.filter(slot => slot.mirrored).length;
    const quotaCache = slots.filter(slot => slot.cacheShown).length;
    const cacheSubscribed = slots.filter(slot => slot.cacheSubscribed).length;
    const cacheMatched = eligible.filter(slot => slot.desktopOwner === 'subscription').length;
    const cacheReceived = slots.filter(slot => slot.cacheReceived).length;
    const cacheCurrent = slots.filter(slot => slot.cacheCurrent).length;
    const cacheLocal = slots.filter(slot => slot.cacheLocal).length;
    const cacheChanges = slots.reduce((n, slot) => n + (slot.cacheChanges ?? 0), 0);
    // A verified thread may still have no samples. Count only the buttons
    // the renderer confirmed were visible, never their values or IDs.
    const readings = slots.some(s => s.readings) ? {
      context: slots.filter(s => s.readings?.context).length,
      speed: slots.filter(s => s.readings?.speed).length,
    } : undefined;
    return { windows: ids.size, counts, ...(mirrored ? { mirrored } : {}),
      ...(cacheSubscribed ? { cacheSubscribed } : {}), ...(cacheReceived ? { cacheReceived } : {}),
      ...(cacheMatched ? { cacheMatched } : {}),
      ...(cacheCurrent ? { cacheCurrent } : {}), ...(cacheLocal ? { cacheLocal } : {}),
      ...(cacheChanges ? { cacheChanges } : {}),
      ...(slots.length === 1 && slots[0]?.cacheWait ? { cacheWait: slots[0].cacheWait } : {}),
      ...(quotaCache ? { quotaCache } : {}), ...(readings ? { readings } : {}) };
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
    this.#usage?.clear();
    this.#local?.clear();
    clearTimeout(this.#wake);
    this.#radar?.stop();
    this.#quota?.clear();
    await Promise.all([...this.#slots.keys()].map(id => this.#drop(id)));
  }
}
