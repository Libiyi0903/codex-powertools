import type { ComposerReading, Desktop, Page, Presentation, Reading, RenderResult } from '../../contracts/desktop-bridge.ts';
import type { TaskReading } from '../../contracts/desktop-task.ts';
import type { Resolution } from '../../adapters/local-session/thread-index.ts';
import { MetricsReader } from '../metrics/metrics-reader.ts';
import { personalState, preview } from '../quota/personal-reset.ts';
import type { QuotaMonitor } from '../quota/quota-controller.ts';
import type { QuotaOwner, QuotaStatus } from '../../contracts/quota.ts';
import { cacheReading } from '../quota/quota-controller.ts';
import type { ResetRadar } from '../reset-radar/radar-controller.ts';
import type { DashboardView } from '../../contracts/dashboard.ts';
import type { MaintenanceAction, MaintenanceBridge, MaintenanceView } from '../../contracts/maintenance.ts';
import type { UsageReader } from '../../contracts/account-usage.ts';
import { UsageSession } from '../overview/account-usage-session.ts';
import { LocalSession } from '../overview/local-usage-controller.ts';
import type { LocalSource } from '../overview/local-usage-controller.ts';
import { GitController, inside } from '../git/git-controller.ts';
import { setTimeout as delay } from 'node:timers/promises';

import { ExtensionRuntime, type ExtensionOptions } from '../enhancements/runtime.ts';
import { ChatRead } from '../enhancements/chat.ts';
import { extensionTaskKey } from './extension-tasks.ts';
type Resolver = (id: string) => Promise<Resolution>;
type TrackerRadar = Pick<ResetRadar, 'tick' | 'view' | 'refresh' | 'stop'>;
type WindowStatus = Exclude<Reading['state'], 'identified'> | Resolution['state'] |
  'bound-hidden' | 'bound-covered' | 'quota-only' | 'quota-hidden' | 'switching' | 'reconnecting';
type Cached = { id: string; revision: number; result: Resolution; until: number; misses: number };
type Pane = {
  page: Page; cached?: Cached; reader?: MetricsReader; turns?: number; git?: GitController;
  suspended?: { cwd: string; root?: string };
  resolving?: boolean; chat?: ChatRead;
};
type PaneView = {
  state: WindowStatus; quota?: boolean; completed?: boolean;
  frame?: Pick<Presentation, 'label' | 'metrics' | 'verifiedTurn' | 'git'>;
};
type Slot = {
  page: Page; panes: Map<number, Pane>;
  resumeView?: MaintenanceView;
  paneStates?: WindowStatus[];
  ownerRevision?: number; quotaEpoch?: number; owner?: QuotaOwner; checking?: boolean; quotaEligible?: boolean; mirrored?: boolean;
  trackerSerial?: number; radarEligible?: boolean; desktopOwner?: 'account' | 'subscription';
  showingNotice?: boolean;
  coldUsage?: ReturnType<typeof cacheReading>; cacheShown?: boolean; cacheSubscribed?: boolean; cacheReceived?: boolean;
  cacheAt?: number; cacheChanges?: number; cacheCurrent?: boolean; cacheLocal?: boolean;
  cacheWait?: Reading['cacheWait'];
  readings?: RenderResult['readings'];
};
type StatusCounts = Partial<Record<WindowStatus, number>>;
export type Summary = {
  windows: number; counts: StatusCounts; split?: StatusCounts; mirrored?: number; quotaCache?: number;
  settingsOnly?: number;
  cacheMatched?: number;
  cacheSubscribed?: number; cacheReceived?: number; cacheCurrent?: number; cacheLocal?: number; cacheChanges?: number;
  cacheWait?: Reading['cacheWait'];
  readings?: { context: number; speed: number };
};
const rolloutRetries = [120, 300, 600];
// A history edit can replace the active file without changing the page or thread.
const rolloutRecheckMs = 2000;

// A target owns one account and dashboard. Each composer owns its own session,
// even when its neighbour is in the same worktree. The status report exposes
// counts only, never paths, thread IDs, or pane identities.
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
  readonly #extensions?: ExtensionOptions;
  readonly #runtime?: ExtensionRuntime;
  #activeQuota = false;
  // A retired first lookup can only be replaced with fresh subscription evidence.
  #initial?: { id: string; workspace?: string; member?: string; pending?: boolean; subscribed?: boolean } | null;
  #lastEvent?: number;
  #lastSync?: number;
  #eventGeneration?: number;
  #knownEvents = new Set<string>();
  readonly #slots = new Map<string, Slot>();
  #closed = false;
  #pauseSent = false;
  #pending?: Promise<Summary>;
  #wake?: NodeJS.Timeout;
  #wakeAt = Infinity;

  constructor(desktop: Desktop, resolve: Resolver, quota?: QuotaMonitor,
      radar?: TrackerRadar, usage?: UsageReader, local?: LocalSource,
      verifyWorkspace?: (workspace: MetricsReader['workspace']) => Promise<boolean>,
      verifyTurn?: (workspace: MetricsReader['workspace'], turn: string, bytes: number) => Promise<boolean>,
      maintenance?: MaintenanceBridge, extensions?: ExtensionOptions) {
    if (extensions) this.#runtime = new ExtensionRuntime(extensions);
    this.#extensions = extensions;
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

  #verifiedOwner(slot: Slot) {
    if (!slot.quotaEligible || !slot.desktopOwner || !slot.owner?.member || !slot.owner.binding ||
        slot.checking || !this.#quota?.permits?.(slot.owner)) return;
    return slot.owner;
  }

  async #focus(owner: QuotaOwner, target: string) {
    const route = this.#runtime?.locate(owner,target);
    if (!route) return false;
    const dest = this.#slots.get(route.windowKey);
    const member = dest && this.#verifiedOwner(dest);
    if (!dest || !member || member.binding !== owner.binding || member.member !== owner.member ||
        dest.quotaEpoch === undefined || dest.ownerRevision === undefined) return false;
    const pane = dest.panes.get(route.paneId);
    if (pane?.cached?.revision !== route.revision || pane.reader?.workspace.threadId !== route.threadId ||
        pane.resolving || !this.#extensions || !pane.reader.ownerMatches(this.#extensions.salt,member)) return false;
    const turn = pane.reader.latestTurnId();
    if (!turn || route.turn !== extensionTaskKey(this.#extensions.salt,'local',route.threadId,turn)) return false;
    return await dest.page.focusTask?.(route.threadId, route.revision, dest.quotaEpoch, dest.ownerRevision)
      .catch(() => false) ?? false;
  }

  #retireInitial() {
    if (this.#initial?.pending && !this.#closed) this.#quota?.clear();
    this.#initial = null;
  }

  // Keep the public radar, account verification and version check independent.
  // Only the settings pane may supply maintenance commands or installation tokens.
  #track(slot: Slot, tracker: Reading['tracker'], maintenance?: MaintenanceView, pause?: number) {
    const action = tracker?.action;
    const settings = tracker?.open && tracker.page === 'settings';
    const prefs = maintenance?.preferences;
    // A quick close can beat the next poll. Honor only an explicit pause
    // for this revision, once across all windows sampled in the same tick.
    if (prefs?.enabled && !this.#pauseSent &&
        (settings ? action === `pt:pref:enabled:0:${prefs.revision}` : pause === prefs.revision)) {
      this.#pauseSent = true;
      this.#maintenance?.dispatch(`pt:pref:enabled:0:${prefs.revision}`);
    } else if (typeof action === 'string' && action.startsWith('pt:ext:')) {
      if (settings && prefs?.enabled && this.#extensions) {
        void this.#extensions.preferences.change(action, prefs.revision).then(() => this.requestTick());
      }
    } else if (settings && typeof action === 'string' && action.startsWith('pt:') &&
        !action.startsWith('pt:pref:enabled:')) {
      this.#maintenance?.dispatch(action as MaintenanceAction);
    }
    if (tracker?.open && action === 'refresh') this.#radar?.refresh();
    if (!tracker?.open || (this.#local && !tracker.workspace)) slot.trackerSerial = undefined;
    if (slot.radarEligible) this.#radar?.tick(false, !tracker?.open || tracker.page !== 'radar');
    // The detail read already includes quota. Do not also refresh the footer.
    if (tracker?.open && action === 'verify' && this.#allowed(slot)) {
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
    if (radar?.source !== 'primary' || !radar.complete || radar.stale || radar.syncFailed || radar.loading ||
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
      waiting: 'loading' | QuotaStatus = 'identity', maintenance?: DashboardView['settings']) {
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
      this.#local?.withdrawal(tracker?.localRevision, allowed && slot.desktopOwner ? slot.owner : undefined);
    let workspace: Pick<DashboardView, 'usage' | 'usageRevision'> | undefined =
      this.#usage?.withdrawal(tracker?.usageRevision);
    const overview = tracker?.page === 'overview';
    if (tracker?.open && (overview || tracker.action === 'usage' || tracker.action === 'local')) {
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
        // A click may be followed by an immediate tab switch. Only send the board when visible.
        if (overview || tracker.action === 'local') {
          const snapshot = this.#local?.snapshot(slot.owner, tracker.localRevision, tracker.action === 'local',
            reset ? reset * 1000 : undefined);
          if (overview) local = snapshot;
        }
        // With local records available, only read daily usage when that source is selected.
        if ((overview && (!this.#local || tracker.workspace)) || tracker.action === 'usage') {
          const snapshot = this.#usage?.snapshot(slot.owner, tracker.usageRevision,
            slot.trackerSerial !== tracker.serial, tracker.action === 'usage');
          if (overview) workspace = snapshot ?? { usage: { state: 'unavailable' } };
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
        overviewRefreshing: !!(overview && allowed && slot.desktopOwner &&
          (this.#local?.refreshing ?? this.#usage?.refreshing)),
        ...(tracker.page === 'settings' ? { settings: maintenance && this.#extensions
          ? { ...maintenance, extensions: this.#extensions.preferences.state } : maintenance } : {}),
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
    this.#runtime?.remove(id);
    if (slot) {
      if (id === this.#initial?.id) this.#retireInitial();
      // Losing the last trusted document can hide a logout, even when a
      // replacement target attaches in the same poll.
      if (!this.#closed && this.#activeQuota && slot.quotaEligible && this.#allowed(slot) &&
          ![...this.#slots.values()].some(other => other.quotaEligible && this.#allowed(other))) {
        this.#quota?.clear();
        this.#activeQuota = false;
      }
      await Promise.all([...slot.panes.values()].map(pane => this.#unbind(pane)));
      await slot.page.dispose().catch(() => {});
    }
  }

  async #unbind(pane: Pane, protectWorkspace = false) {
    // While a pane is suspended we cannot prove its worktree is idle.
    const { reader, git } = pane;
    if (!protectWorkspace) pane.suspended = undefined;
    else if (reader) pane.suspended = { cwd: reader.activity().cwd, root: git?.root };
    pane.chat?.cancel();
    pane.chat = undefined;
    pane.reader = undefined;
    pane.turns = undefined;
    pane.git = undefined;
    await Promise.all([reader?.close(), git?.stop()]);
  }

  async #confirmedEnd(reader: MetricsReader, status?: TaskReading | null) {
    if (status?.task !== 'unknown' || status.historyTurn === undefined || !this.#verifyWorkspace || !this.#verifyTurn) return false;
    const end = reader.idleEnd();
    if (!end || (status.historyTurn !== null && status.historyTurn !== end.turn)) return false;
    return await this.#verifyWorkspace(reader.workspace) &&
      await this.#verifyTurn(reader.workspace, end.turn, end.bytes) && await reader.isCurrent();
  }

  *#panes() {
    for (const slot of this.#slots.values()) yield* slot.panes.values();
  }

  #controller(pane: Pane, reader: MetricsReader, revision: number) {
    const { threadId, rollout, cwd } = reader.workspace;
    return new GitController(async (seq, root, taskEpoch) => {
      const current = () => !this.#closed && pane.reader === reader && pane.cached?.revision === revision;
      if (!current() || !pane.page.validGit) return false;
      const match = await this.#resolve(threadId);
      if (match.state !== 'bound' || match.workspace.rollout !== rollout || match.workspace.cwd !== cwd ||
          match.workspace.threadId !== threadId || !current()) return false;
      let historyVerified = false;
      if (root) {
        for (const other of this.#panes()) {
          if (other === pane) continue;
          // A sibling may still be resolving while a branch check is in flight.
          if (other.page === pane.page && other.resolving && !other.reader) return '正在核对同一窗口的其他会话，请稍后再试';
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
            return other.page === pane.page ? '另一对话正在使用该工作区，或无法确认它是否空闲' :
              '另一窗口正在使用该工作区，或无法确认它是否空闲';
          }
        }
        if (taskEpoch === undefined || reader.activity().latestTask !== 'idle') return false;
        const status = await pane.page.taskStatus?.(threadId, revision);
        if (status?.epoch !== taskEpoch) return false;
        if (status.task === 'idle') {
          if (this.#verifyWorkspace && !await this.#verifyWorkspace(reader.workspace)) return '无法核对当前会话索引';
          if (!await reader.isCurrent()) return false;
        } else {
          historyVerified = await this.#confirmedEnd(reader, status);
          if (!historyVerified) return false;
        }
      }
      return await pane.page.validGit(threadId, revision, seq, taskEpoch, historyVerified) && current();
    });
  }

  async #readPage(id: string) {
    let slot = this.#slots.get(id);
    if (!slot) {
      const page = await this.#desktop.attach(id);
      if (this.#closed) { await page.dispose(); return; }
      slot = { page, panes: new Map() };
      this.#slots.set(id, slot);
    }
    // A paused document may still be rebuilding its UI. Only sample an
    // acknowledged page. Retry the rest without remounting healthy siblings.
    if (slot.resumeView) {
      if (!slot.page.settingsOnly) throw new Error('Missing settings bridge');
      const receipt = await slot.page.settingsOnly(false, this.#maintenance?.view() ?? slot.resumeView);
      if (this.#closed || receipt.available !== true) return;
      slot.resumeView = undefined;
    }
    return { slot, reading: await slot.page.sample() };
  }

  // A resumed document keeps its navigation and scroll position. All owner,
  // quota, session and workspace bindings are re-established from scratch.
  resume(pages: Map<string, Page>, resumeView: MaintenanceView) {
    // Account changes were deliberately unobserved during the pause. Do not
    // treat a resumed document as a pristine single-window cold start.
    this.#initial = null;
    for (const [id, page] of pages) this.#slots.set(id, { page, panes: new Map(), resumeView });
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
      const refreshQuota = !tracker?.open && page.reading.refreshQuota;
      const inputs: ComposerReading[] = tracker?.open ? [{ state: 'no-composer', threadId: null, revision }] :
        [page.reading, ...(page.reading.panes ?? [])];
      const keys = new Set(inputs.map(input => input.paneId ?? 0));
      if (keys.size !== inputs.length || new Set(inputs.map(input => input.revision)).size !== inputs.length) {
        // The renderer routes replies by revision. A malformed sample cannot
        // safely receive even a draft frame.
        throw new Error('Conflicting composer identities');
      }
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
      slot.ownerRevision = ownerRevision;
      slot.checking = checkingOwner;
      slot.quotaEpoch = quotaEpoch;
      if (quotaOwner && !checkingOwner) {
        if (quotaOwner.binding !== slot.owner?.binding || quotaOwner.member !== slot.owner?.member) {
          slot.trackerSerial = undefined;
        }
        slot.owner = quotaOwner;
        slot.desktopOwner = 'account';
      }
      const chat = !!tracker?.open || inputs.some(input => input.state === 'identified' || input.state === 'no-thread');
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
            const manual = tracker?.open && tracker.action === 'verify';
            const result = this.#quota.recover(refreshQuota === true || !!manual,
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
      if (eligible && this.#allowed(slot)) this.#activeQuota = true;
      const pause = page.reading.disableRequest;
      const maintenance = chat || radarAvailable || pause !== undefined ? this.#maintenance?.view() : undefined;
      this.#track(slot, tracker, maintenance, pause);
      // Only the public version and channel leave settings. A notification
      // can defer a matching offer, never supply an installation token.
      // A click can reach the host just after the download begins. Forward
      // that exact deferral, but never show another toast during a transfer.
      const offer = (maintenance?.phase === 'ready' || maintenance?.phase === 'applying') &&
        !maintenance.deferred && !maintenance.manualInstallBlocked &&
        maintenance.preferences?.enabled !== false && maintenance.preferences?.autoCheckUpdates !== false
        ? maintenance.available : undefined;
      if (offer && page.reading.deferUpdate === offer.version) {
        this.#maintenance?.dispatch(`pt:later:${offer.version}`);
      }
      const notice = maintenance?.phase === 'ready' && offer?.channel && offer.version !== page.reading.deferUpdate
        ? { version: offer.version, channel: offer.channel, source: maintenance?.source === 'source' } : null;
      slot.mirrored = false;
      slot.readings = undefined;

      // Closing a pane retires just that binding. The dashboard instead hides
      // all panes temporarily, so keep their worktree guards until it closes.
      await Promise.all([...slot.panes].map(async ([key, pane]) => {
        if (keys.has(key)) return;
        if (!tracker?.open) slot.panes.delete(key);
        pane.cached = undefined;
        await this.#unbind(pane, tracker?.open);
      }));
      if (!current()) return 'switching';
      const panes = inputs.map(input => {
        const key = input.paneId ?? 0;
        let pane = slot.panes.get(key);
        if (!pane) {
          pane = { page: slot.page };
          slot.panes.set(key, pane);
        }
        return pane;
      });
      const views = await Promise.all(inputs.map(async (input, index): Promise<PaneView> => {
        const pane = panes[index]!;
        pane.resolving = input.state === 'identified' || !!input.pending;
        try {
          return await this.#readPane(pane, input, current, tracker?.open);
        } catch {
          // Never detach a healthy neighbour when one session cannot be read.
          pane.cached = undefined;
          await this.#unbind(pane, true);
          return { state: 'unavailable', frame: { label: null } };
        } finally {
          pane.resolving = false;
        }
      }));
      if (!current()) return 'switching';

      const owner = this.#verifiedOwner(slot);
      const enhanced = this.#runtime?.sample(id,owner,page.reading,
        inputs.map((input,i) => ({input,reader:panes[i]!.reader})));
      if (enhanced && owner && tracker?.open && tracker.page === 'tasks' && page.reading.taskTarget) {
        enhanced[0]!.locateFailed = !await this.#focus(owner, page.reading.taskTarget);
        if (!current() || this.#verifiedOwner(slot) !== owner) return 'switching';
      }
      if (enhanced && this.#extensions) for (const [index,input] of inputs.entries()) {
        const pane = panes[index]!, reader = pane.reader, ext = enhanced[index]!;
        if (!reader || !owner || input.state !== 'identified' || !ext.verified ||
            !input.threadId || reader.workspace.threadId !== input.threadId) {
          pane.chat?.cancel();
          pane.chat = undefined;
          continue;
        }
        if (!input.chatRequest) { pane.chat?.cancel(); continue; }
        if (input.chatRequest.kind === 'facts' && reader.activity().cwd !== reader.workspace.cwd) {
          ext.chat = {seq: input.chatRequest.seq, facts:{}};
          continue;
        }
        const {preferences,home,salt} = this.#extensions;
        const snapshot = preferences.state;
        pane.chat ??= new ChatRead();
        const same = () => current() && this.#verifiedOwner(slot)?.member === owner.member &&
          this.#verifiedOwner(slot)?.binding === owner.binding && preferences.state === snapshot &&
          slot.ownerRevision === ownerRevision && slot.quotaEpoch === quotaEpoch &&
          pane.reader === reader && pane.cached?.revision === input.revision;
        ext.chat = pane.chat.request(input.chatRequest,reader.workspace,owner,salt,home,
          snapshot.flags,same,() => this.requestTick());
      }

      // Fold all completed turns and manual clicks into one account sample.
      // Both replies carry the same owner check and quota generation.
      const publicRadar = slot.radarEligible || radarRevision !== undefined ?
        this.#preload(tracker, radarRevision) : undefined;
      const pageUpdate = tracker?.open || publicRadar || clearPage || (eligible && this.#quota?.permits) ||
        notice || slot.showingNotice;
      slot.showingNotice = !!notice;
      const needsQuota = views.some(view => view.quota);
      const sampled = !needsQuota ? undefined : this.#allowed(slot) ?
        this.#quota?.sample(refreshQuota === true, views.some(view => view.completed), mirrored) :
        { state: 'identity' as const };
      const account = pageUpdate || views.some(view => view.frame) ?
        this.#account(slot, tracker, sampled, waiting, maintenance) : undefined;

      let responded = false;
      const states = await Promise.all(views.map(async (view, index): Promise<WindowStatus> => {
        if (!account || (!view.frame && !(index === 0 && pageUpdate))) return view.state;
        const pane = panes[index]!;
        const { revision, threadId } = inputs[index]!;
        const rendered = await slot.page.present({
          revision, threadId, quotaEpoch, ownerRevision, publicRadar: index === 0 ? publicRadar : undefined,
          updateNotice: index === 0 ? notice : undefined,
          ...(enhanced ? { enhancements: enhanced[index] } : {}),
          ...account, quota: view.quota ? account.quota : undefined, ...(view.frame ?? { label: null }),
        }).catch(() => undefined);
        if (rendered) responded = true;
        if (!current() || !rendered?.accepted) {
          pane.cached = undefined;
          await this.#unbind(pane, true);
          return rendered ? 'switching' : 'reconnecting';
        }
        slot.mirrored ||= rendered.mirrored;
        slot.cacheShown ||= rendered.cacheShown;
        if (rendered.readings) {
          slot.readings ??= { context: false, speed: false };
          slot.readings.context ||= rendered.readings.context;
          slot.readings.speed ||= rendered.readings.speed;
        }
        if (view.state === 'quota-only' && !rendered.visible) return 'quota-hidden';
        return view.state === 'bound' && !rendered.visible ? 'bound-hidden' : view.state;
      }));
      // A failed render in one pane does not imply a lost document.
      if (!responded && states.includes('reconnecting')) {
        await this.#drop(id);
        return 'reconnecting';
      }
      // Ignore a placeholder primary when only side composers are present.
      const actual = states.filter((_, i) => inputs[i]!.state !== 'no-composer');
      slot.paneStates = actual.length > 1 ? actual : undefined;
      // Host health and update checks count real windows, not composers.
      const priority: WindowStatus[] = ['bound', 'quota-only', 'bound-hidden', 'quota-hidden'];
      return priority.find(state => actual.includes(state)) ?? actual[0] ?? states[0]!;
    } catch {
      await this.#drop(id);
      return 'reconnecting';
    }
  }

  async #readPane(pane: Pane, input: ComposerReading, current: () => boolean, protectWorkspace = false): Promise<PaneView> {
    const { state, threadId: portalId, pending, revision, gitAction, desktopTask } = input;
    const hint = state === 'no-thread' && portalId === null ? pending : undefined;
    const threadId = hint?.threadId ?? portalId;
    if ((!hint && state !== 'identified') || !threadId) {
      pane.cached = undefined;
      await this.#unbind(pane, protectWorkspace);
      if (state === 'no-thread' && threadId === null && (this.#quota || this.#radar)) {
        return { state: 'quota-only', quota: true, frame: { label: null } };
      }
      return { state: state === 'identified' ? 'no-thread' : state };
    }
    const cache = pane.cached;
    if (cache?.id !== threadId || cache?.revision !== revision) await this.#unbind(pane);
    if (!cache || cache.id !== threadId || cache.revision !== revision || cache.until <= Date.now()) {
      pane.cached = undefined;
      const result = await this.#resolve(threadId);
      if (!current()) return { state: 'switching' };
      if (result.state === 'bound' && result.workspace.threadId !== threadId) throw new Error('Wrong session');
      // A new thread can be visible just before its file or header exists.
      const misses = result.state === 'not-found' || result.state === 'invalid-meta'
        ? 1 + (cache?.id === threadId && cache.revision === revision ? cache.misses : 0) : 0;
      const retry = rolloutRetries[misses - 1];
      pane.cached = {
        id: threadId, revision, result, misses,
        until: Date.now() + (retry ?? rolloutRecheckMs),
      };
    }
    const { result, misses, until } = pane.cached!;
    if (misses && misses <= rolloutRetries.length) this.requestTick(Math.max(1, until - Date.now()));
    if (result.state !== 'bound') await this.#unbind(pane, true);
    else if (pane.reader?.workspace.rollout !== result.workspace.rollout ||
             pane.reader.workspace.cwd !== result.workspace.cwd ||
             pane.reader.workspace.historyIncomplete !== result.workspace.historyIncomplete ||
             JSON.stringify(pane.reader.workspace.history) !== JSON.stringify(result.workspace.history)) {
      await this.#unbind(pane);
      if (!current()) return { state: 'switching' };
      pane.reader = new MetricsReader(result.workspace);
    }
    const features = this.#extensions?.preferences.state.flags;
    if (features) pane.reader?.enableTaskEvidence(features.tasks);
    const metrics = await pane.reader?.readBurst(current);
    if (!current()) return { state: 'switching' };
    if (metrics === 'loading') this.requestTick(30);
    if (metrics === 'unavailable') {
      pane.cached = undefined;
      await this.#unbind(pane, true);
    }
    // A pending composer never authorizes workspace controls. Reject
    // stale rows and incomplete rollouts before sending anything to the UI.
    const verified = !hint || (typeof metrics === 'object' && pane.reader?.matchesTurn(hint.turnId));
    if (!hint && pane.reader && pane.page.validGit && current()) {
      const first = !pane.git;
      pane.git ??= this.#controller(pane, pane.reader, revision);
      const { latestTask, cwd, roots, generation, epoch } = pane.reader.activity();
      const checking = gitAction ? gitAction.kind !== 'open' && gitAction.kind !== 'close' : pane.git.menuOpen;
      const task = latestTask === 'busy' || desktopTask?.task === 'busy' ? 'busy' :
        latestTask === 'idle' && (desktopTask?.task === 'idle' ||
          (checking && await this.#confirmedEnd(pane.reader, desktopTask))) ? 'idle' : 'unknown';
      if (!current()) return { state: 'switching' };
      pane.git.sample({ cwd, roots, generation, epoch, task, desktopEpoch: desktopTask?.epoch ?? -1 }, gitAction);
      // Publish metrics without waiting for Git discovery on navigation.
      if (first || gitAction) {
        const git = pane.git;
        const done = git.settled();
        if (gitAction) await Promise.race([done, delay(280, undefined, { ref: false })]);
        if (first || git.view()?.waiting) void done.then(() => {
          if (current() && pane.git === git) this.requestTick();
        });
      }
    }
    if (!current()) return { state: 'switching' };
    const turns = verified && typeof metrics === 'object' ? metrics.turns : undefined;
    const completed = turns !== undefined && pane.turns !== undefined && turns > pane.turns;
    if (turns !== undefined) pane.turns = turns;
    // The first ID can precede the rollout or its complete header.
    const awaitingRollout = result.state === 'not-found' ||
      (result.state === 'invalid-meta' && misses <= rolloutRetries.length);
    return {
      state: verified ? result.state : 'quota-only',
      quota: !!hint || result.state === 'bound' || awaitingRollout,
      completed,
      frame: {
        label: !hint && result.state === 'bound' ? result.workspace.label : null,
        verifiedTurn: verified ? hint?.turnId : undefined, metrics: verified ? metrics : undefined,
        git: hint ? undefined : pane.git?.view(),
      },
    };
  }

  async #tick(): Promise<Summary> {
    this.#pauseSent = false;
    this.#runtime?.begin(this.#quota?.generation ?? 0);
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
      return !r || r.state !== 'no-composer' || r.panes?.length || r.radarAvailable || r.tracker?.open || r.quotaEpoch ||
        r.checkingOwner || r.ownerRevision || r.quotaOwner || r.quotaSnapshot || r.cacheOwner || r.usageCache;
    }) : targets;
    const only = candidates.length === 1 ? candidates[0] : undefined;
    if (this.#initial === undefined) this.#initial = only ? { id: only } : null;
    else if (this.#initial && this.#initial.id !== only) this.#retireInitial();
    const states = await Promise.all(targets.map((id, i) => {
      const page = pages?.[i];
      return pages && !page ? 'reconnecting' as const : this.#sync(id, id === only, page || undefined);
    }));
    const counts: StatusCounts = {}, split: StatusCounts = {};
    for (const state of states) counts[state] = (counts[state] ?? 0) + 1;
    // Drafts and bound sessions share the account and its in-flight lookup.
    const slots = [...this.#slots.values()];
    // Require fresh page evidence after a conflict, including A -> B -> A.
    for (const slot of slots) {
      for (const state of slot.paneStates ?? []) split[state] = (split[state] ?? 0) + 1;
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
    return { windows: ids.size, counts, ...(Object.keys(split).length ? { split } : {}), ...(mirrored ? { mirrored } : {}),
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

  async stop(keepPages?: Map<string, Page>) {
    this.#closed = true;
    this.#runtime?.clear();
    this.#usage?.clear();
    this.#local?.clear();
    clearTimeout(this.#wake);
    this.#radar?.stop();
    this.#quota?.clear();
    if (keepPages) {
      // Drain the previous poll before changing the renderer's mode. A late
      // presentation must never arrive after the settings-only receipt.
      await this.#pending?.catch(() => {});
      await Promise.all([...this.#slots].map(async ([id, slot]) => {
        this.#slots.delete(id);
        keepPages.set(id, slot.page);
        await Promise.all([...slot.panes.values()].map(pane => this.#unbind(pane)));
      }));
      return;
    }
    await Promise.all([...this.#slots.keys()].map(id => this.#drop(id)));
  }
}
