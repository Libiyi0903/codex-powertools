import { personalReading, personalState, validUntil } from './personal-reset.ts';
import type { PersonalResetView, ResetSummary } from './personal-reset.ts';
import type { CachedUsage } from './usage-cache.ts';
export type { PersonalResetView } from './personal-reset.ts';

// Public quota data contains only window measurements and state, never
// identifiers, credits, plan details or historical session rate_limits.
export type QuotaWindow = { minutes: number; remaining: number; resetsAt: number | null; rounded?: boolean };
export type QuotaStatus = 'signed-out' | 'unsupported' | 'identity' | 'no-limits' | 'expired' |
  'unavailable' | 'network' | 'timeout' | 'failed';
export type QuotaResult = { state: 'ready'; windows: QuotaWindow[] } | { state: QuotaStatus };
export type QuotaView = { state: 'ready'; windows: QuotaWindow[]; checkedAt: number; refreshing?: boolean;
  mirrored?: boolean; nativeOnly?: boolean; fromCache?: boolean } |
  { state: 'loading' | QuotaStatus };
// These comparison keys stay on the local bridge. Limits can identify a
// workspace without identifying the person who is signed into it.
export type QuotaOwner = { binding: string; member?: string };
export type DesktopQuota = QuotaOwner & { primary?: unknown; secondary?: unknown; pairedAt?: number };
// Worker only. The subject is an opaque comparison key, never a renderer field.
export type VerifiedAccount = { subject: string; member?: string; personal?: ResetSummary };
export type QuotaRead = QuotaResult & { verified?: VerifiedAccount };
export type QuotaSource = {
  read: (signal: AbortSignal, desktop?: () => DesktopQuota | undefined, detailed?: boolean) => Promise<QuotaRead>;
  stamp: () => string;
  watch?: (changed: (force?: boolean) => void) => () => void;
  binding?: () => string | undefined;
  reset?: () => void;
};
type Recovery = { owner?: QuotaOwner; state: 'loading' | QuotaStatus; retryable?: boolean };
export type QuotaMonitor = {
  readonly generation?: number;
  observe?: (identityChanged: boolean, snapshot?: DesktopQuota, owner?: QuotaOwner) => void;
  observeCache?: (data: CachedUsage) => void;
  sample: (manual?: boolean, completedTurn?: boolean, mirrored?: boolean) => QuotaView;
  current?: () => QuotaView;
  personal?: (trigger?: 'open' | 'manual' | 'event', mirrored?: boolean) => PersonalResetView;
  canRebind?: (data: CachedUsage) => boolean;
  recover?: (manual: boolean, workspace?: string, member?: string, live?: CachedUsage) => Recovery;
  permits?: (owner?: QuotaOwner) => boolean;
  background?: (event: boolean, mirrored: boolean) => void;
  tracker?: () => { quota: QuotaView; personal: PersonalResetView };
  canMirror?: () => boolean;
  clear: () => void;
};
type Row = Record<string, unknown>;
export function record(value: unknown): Row | undefined {
  return !!value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

export function codexBucket(result: unknown): Row | undefined {
  const data = record(result);
  if (!data) return;
  // When the keyed response is present but lacks codex, its legacy view can
  // belong to another model. Never borrow a window from another meter.
  const bucket = data.rateLimitsByLimitId == null ? record(data.rateLimits) :
    record(record(data.rateLimitsByLimitId)?.codex);
  if (bucket?.limitId != null && bucket.limitId !== 'codex') return;
  return bucket;
}

export function readWindows(result: unknown, now = Date.now()): QuotaResult {
  const limits = codexBucket(result);
  const windows = new Map<number, QuotaWindow>();
  let expired = false;
  for (const item of [limits?.primary, limits?.secondary]) {
    const candidate = record(item);
    if (!candidate) continue;
    const minutes = candidate.windowDurationMins, used = candidate.usedPercent;
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0 ||
        typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const rawReset = candidate.resetsAt;
    // The wire format is Unix seconds. Treat missing or malformed timestamps
    // as unknown. Do not turn a millisecond value into a far-future reset.
    const resetsAt = typeof rawReset === 'number' && Number.isSafeInteger(rawReset) &&
      rawReset > 0 && rawReset < 100_000_000_000 ? rawReset : null;
    if (resetsAt !== null && resetsAt * 1000 <= now) { expired = true; continue; }
    // Preserve small nonzero balances and consumption until presentation.
    const remaining = 100 - used;
    const prior = windows.get(minutes);
    if (prior && (prior.remaining !== remaining || prior.resetsAt !== resetsAt)) return { state: 'no-limits' };
    windows.set(minutes, { minutes, remaining, resetsAt });
  }
  if (!windows.size) return { state: expired ? 'expired' : 'no-limits' };
  return { state: 'ready', windows: [...windows.values()].sort((a, b) => a.minutes - b.minutes) };
}

type ReadKind = 'quota' | 'summary' | 'details';
const fallbackMs = 120_000;
const refreshGraceMs = 35_000; // Allow for CLI discovery and the bounded server request.
const resetAt = (windows: QuotaWindow[]) =>
  Math.min(...windows.map(w => w.resetsAt === null ? Infinity : w.resetsAt * 1000));

export function cacheReading(data: CachedUsage, now: number): Extract<QuotaView, { state: 'ready' }> | undefined {
  const { checkedAt } = data;
  if (!data.member || !data.binding || !Number.isSafeInteger(checkedAt) ||
      checkedAt > now || now - checkedAt >= fallbackMs) return;
  const result = readWindows({ rateLimits: data }, now);
  if (result.state !== 'ready' || result.windows.some(w => w.resetsAt === null)) return;
  return { ...result, checkedAt, fromCache: true };
}

// One non-blocking source per assistant, shared by all bound windows. Slow
// quota I/O must never block the composer, its lease or a version handover.
export class QuotaService implements QuotaMonitor {
  readonly #source: QuotaSource;
  readonly #now: () => number;
  readonly #changed?: () => void;
  #stamp?: string;
  #view: QuotaView = { state: 'loading' };
  #personal = personalState('idle');
  #subject?: string;
  #baseline?: { count: number | null; windows: QuotaWindow[] };
  #readingDetails = false;
  #pendingDetails = false;
  #lastDetailStart = -Infinity;
  #verifyAt = 0;
  #retryAt = 0;
  #verifyFailures = 0;
  #generation = 0;
  #binding?: string;
  #desktopOwner?: QuotaOwner;
  #member?: string;
  #firstLookup = true;
  #startup?: { snapshot: DesktopQuota; at: number };
  #inFlight?: AbortController;
  #unwatch?: () => void;
  #next = 0;
  #desktopReply: 'missing' | 'current' | 'conflict' = 'missing';
  #cacheAfter = 0;
  #failures = 0;
  #lastStart = -Infinity;
  #lastManual = -Infinity;

  constructor(source: QuotaSource, now = Date.now, changed?: () => void) {
    this.#source = source;
    this.#now = now;
    this.#changed = changed;
  }

  get generation() { return this.#generation; }

  #forgetPersonal() {
    this.#member = undefined;
    this.#subject = this.#baseline = undefined;
    this.#personal = personalState('idle');
    this.#readingDetails = this.#pendingDetails = false;
    this.#lastDetailStart = -Infinity;
    this.#verifyAt = this.#retryAt = this.#verifyFailures = 0;
  }

  #invalidate() {
    this.#cacheAfter = this.#now();
    this.#firstLookup = false;
    this.#generation++;
    this.#binding = undefined;
    // File events can follow the desktop's new account reply. Only an
    // explicit desktop identity change or shutdown may forget that owner.
    this.#startup = undefined;
    this.#view = { state: 'loading' };
    this.#forgetPersonal();
    this.#inFlight?.abort();
    this.#inFlight = undefined;
    this.#source.reset?.();
    this.#lastStart = this.#lastManual = -Infinity;
    this.#next = 0;
    this.#desktopReply = 'missing';
    this.#failures = 0;
  }

  // An authenticated desktop cache can update the measured windows, but
  // cannot establish the owner or authorize personal credits / usage reads.
  observeCache(data: CachedUsage) {
    if (!this.permits(data) || !this.#check() || data.checkedAt <= this.#cacheAfter) return;
    const now = this.#now();
    const next = cacheReading(data, now);
    if (!next) return;
    const old = this.#view;
    if (old.state === 'ready') {
      if (old.fromCache && next.checkedAt <= old.checkedAt) return;
      for (const window of old.windows) {
        if (window.resetsAt !== null && window.resetsAt * 1000 <= now) continue;
        const fresh = next.windows.find(w => w.minutes === window.minutes);
        if (!fresh || (window.resetsAt !== null && fresh.resetsAt !== window.resetsAt) ||
            fresh.remaining > window.remaining) return;
      }
      // A hot attach can verify an already-populated cache. Accept the
      // earlier timestamp only for an exact match, never backdate a change.
      if (next.checkedAt < old.checkedAt && next.checkedAt < this.#lastStart &&
          (old.windows.length !== next.windows.length || old.windows.some((w, i) =>
            w.minutes !== next.windows[i]?.minutes || w.resetsAt !== next.windows[i]?.resetsAt ||
            w.remaining !== next.windows[i]?.remaining))) return;
    } else if (old.state === 'signed-out' || old.state === 'unsupported' || old.state === 'identity') return;
    this.#view = this.#inFlight ? { ...next, refreshing: true } : next;
    this.#desktopReply = 'current';
    this.#next = Math.min(next.checkedAt + fallbackMs, resetAt(next.windows));
    if (this.#baseline) this.#baseline.windows = next.windows;
  }

  #check() {
    let stamp: string;
    try { stamp = this.#source.stamp(); }
    catch {
      this.#invalidate();
      this.#view = { state: 'identity' };
      this.#stamp = undefined;
      return false;
    }
    if (this.#stamp !== stamp) {
      if (this.#stamp !== undefined) this.#invalidate();
      this.#stamp = stamp;
    }
    return true;
  }

  // Only the initial lookup may show a recent native account + limits pair
  // during independent verification. A login boundary disables that shortcut.
  observe(identityChanged: boolean, snapshot?: DesktopQuota, owner?: QuotaOwner) {
    if (!identityChanged && !owner && !snapshot) return;
    if (!this.#check()) { this.#changed?.(); return; }
    const expected = this.#desktopOwner ?? (this.#binding ? { binding: this.#binding, member: this.#member } : undefined);
    const changed = owner && expected && (owner.binding !== expected.binding || owner.member !== expected.member);
    // A legacy RPC can supply a verified account pair without a workspace
    // binding. A later desktop owner must not inherit that unbound snapshot.
    const unbound = this.#subject && !this.#binding && (owner || snapshot);
    if (identityChanged || unbound || changed) {
      this.#invalidate();
      this.#desktopOwner = owner ?? (unbound && snapshot ? { binding: snapshot.binding } : undefined);
      this.#changed?.();
      return;
    }
    if (owner) this.#desktopOwner = owner;
    if (!snapshot) return;
    if (this.#desktopOwner && (this.#desktopOwner.binding !== snapshot.binding ||
        (snapshot.member && snapshot.member !== this.#desktopOwner.member))) {
      this.#invalidate();
      this.#changed?.();
      return;
    }
    // After a desktop-only recovery, keep applying the same period and
    // monotonicity checks to subsequent replies from that exact member.
    const nativeFeed = this.#desktopReply !== 'missing' && this.permits(snapshot);
    if (!this.#binding && !nativeFeed) {
      const now = this.#now();
      const starting = this.#firstLookup && this.#view.state === 'loading';
      // The CLI may have failed before the desktop finished its first load.
      // Only a fresh pair on this pristine login can supply the windows. It
      // does not grant a private summary, a CLI binding or a reusable owner.
      const retry = this.#generation === 0 && this.#view.state === 'identity' &&
        !!snapshot.member && snapshot.pairedAt !== undefined && snapshot.pairedAt >= this.#lastStart;
      if (!starting && !retry) return;
      if (starting) this.#startup = { snapshot, at: now };
      if (this.#desktopOwner?.binding === snapshot.binding && this.#desktopOwner.member === snapshot.member &&
          snapshot.pairedAt !== undefined &&
          now >= snapshot.pairedAt && now - snapshot.pairedAt <= 15_000) {
        const result = readWindows({ rateLimits: snapshot }, now);
        if (result.state === 'ready') {
          this.#view = { ...result, checkedAt: now, ...(starting && { refreshing: true }) };
          if (retry) {
            this.#desktopReply = 'current';
            this.#next = this.#retryAt = Math.min(now + fallbackMs, resetAt(result.windows));
          }
          this.#changed?.();
        }
      }
      return;
    }
    if (this.#binding && snapshot.binding !== this.#binding) {
      this.#invalidate();
      this.#changed?.();
      return;
    }
    if (this.#inFlight || this.#view.state !== 'ready') return;
    const now = this.#now();
    const result = readWindows({ rateLimits: snapshot }, now);
    if (result.state !== 'ready') {
      this.#invalidate();
      this.#changed?.();
      return;
    }
    for (const old of this.#view.windows) {
      if (old.resetsAt !== null && old.resetsAt * 1000 <= now) continue;
      const next = result.windows.find(w => w.minutes === old.minutes);
      if (!next || (old.resetsAt !== null && next.resetsAt !== old.resetsAt) || next.remaining > old.remaining) {
        // The ring alone cannot resolve a missing window or a reset change.
        // Keep the existing fallback deadline unless a consistent reply arrives.
        this.#desktopReply = 'conflict';
        return;
      }
    }
    this.#view = { ...result, checkedAt: now };
    if (this.#baseline) this.#baseline.windows = result.windows;
    this.#desktopReply = 'current';
    this.#next = Math.min(now + fallbackMs, resetAt(result.windows));
    if (!this.#binding) this.#retryAt = this.#next;
    this.#changed?.();
  }

  // A boundary revokes every earlier cache observation. A newer live pair
  // may request another independent check, but cannot itself grant access.
  canRebind(data: CachedUsage) {
    return !this.#desktopOwner && data.checkedAt > this.#cacheAfter && !!cacheReading(data, this.#now());
  }

  recover(manual: boolean, workspace?: string, member?: string, live?: CachedUsage): Recovery {
    if (!this.#watch() || this.#desktopOwner) return { state: 'identity' };
    const paired = live && live.binding === workspace && live.member === member && this.canRebind(live);
    if (this.#generation !== 0 && !paired) return { state: 'identity' };
    if (workspace && this.#binding && workspace !== this.#binding) return { state: 'identity' };
    if (member && this.#member && member !== this.#member) return { state: 'identity' };
    if (this.#binding && this.#subject && this.#member && (this.#personal.checkedAt !== null || paired)) {
      const owner = { binding: this.#binding, member: this.#member };
      this.#desktopOwner = owner;
      return { owner, state: 'loading' };
    }
    // Incomplete startup data must never become a personal baseline. Keep
    // the workspace constraint, but discard an unidentified subject before
    // a manual retry. A known member still requires the same subject.
    if (this.#view.state === 'ready' && !this.#inFlight) {
      if (!this.#member) this.#forgetPersonal();
      this.#source.reset?.();
      this.#view = { state: 'identity' };
      this.#retryAt = this.#now() + fallbackMs;
    }
    // The existing desktop shortcut brackets a matching snapshot with two
    // account/read calls. Do not make local history wait for credit details.
    const now = this.#now();
    if (paired && !manual && !this.#inFlight && now >= this.#retryAt) {
      this.#startup = { snapshot: live, at: now };
      this.#start(now, false, false);
      return { state: 'loading' };
    }
    // Keep the button live without turning every companion tick into a retry.
    if (!manual && this.#view.state === 'identity') return { state: 'identity', retryable: true };
    if (manual) this.personal('manual');
    else this.background();
    if (this.#view.state === 'identity') return { state: 'identity', retryable: true };
    return { state: this.#view.state === 'ready' ? 'loading' : this.#view.state };
  }

  // A generation invalidates old work but is never proof of page ownership.
  permits(owner?: QuotaOwner) {
    return !!owner?.binding && !!owner.member && owner.binding === this.#desktopOwner?.binding &&
      owner.member === this.#desktopOwner.member;
  }

  canMirror() {
    return this.#view.state === 'ready' && this.#desktopReply !== 'conflict' &&
      (!!this.#binding || this.#desktopReply === 'current');
  }

  #watch() {
    if (!this.#unwatch && this.#source.watch) {
      try {
        this.#unwatch = this.#source.watch(force => {
          // Watch events can arrive several times for one atomic file write.
          // Compare metadata before discarding an in-progress replacement.
          if (!this.#unwatch) return;
          const generation = this.#generation;
          if (force) this.#invalidate();
          else this.#check();
          if (generation !== this.#generation) this.#changed?.();
        });
      } catch { /* The per-sample metadata check stays active. */ }
    }
    return this.#check();
  }

  // A tracker-only document has no composer to poll. Observing either
  // snapshot never schedules a network read, even after the 60 s cache TTL.
  tracker() {
    const personal = this.personal();
    return { quota: this.#snapshot(), personal };
  }

  current(): QuotaView {
    this.#watch();
    return this.#snapshot();
  }

  #snapshot(): QuotaView {
    if (this.#view.state !== 'ready') return this.#view;
    const now = this.#now();
    if (resetAt(this.#view.windows) > now) return this.#view;
    const windows = this.#view.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
    return windows.length ? { ...this.#view, windows } : { state: 'expired' };
  }

  #expire(now: number) {
    const at = this.#personal.checkedAt;
    if (at !== null && this.#personal.state !== 'expired' && (now < at || now >= validUntil(this.#personal))) {
      this.#personal = personalState('expired', at);
      this.#verifyAt = 0;
    }
  }

  personal(trigger?: 'open' | 'manual' | 'event', mirrored = false): PersonalResetView {
    if (trigger === 'event') {
      this.background(true, mirrored);
      return this.#personal;
    }
    if (!this.#watch()) return personalState('identity');
    const now = this.#now();
    this.#expire(now);
    const at = this.#personal.checkedAt;
    const manual = trigger === 'manual';
    const recent = this.#binding && this.#subject && at !== null && now >= at && now - at < 60_000 &&
      this.#personal.state !== 'expired';
    const debounce = now >= this.#lastDetailStart && now - this.#lastDetailStart < 2500;
    if ((manual || (trigger === 'open' && !recent && now >= this.#retryAt)) &&
        !this.#readingDetails && !this.#pendingDetails && !debounce) {
      this.#personal = { ...this.#personal, state: 'loading' };
      if (this.#inFlight) this.#pendingDetails = manual;
      else this.#start(now, manual, mirrored && this.canMirror(), 'details');
    }
    return this.#personal;
  }

  // Driven by the existing companion poll. A normal quota RPC satisfies
  // this deadline too, but native startup pairs never do.
  background(event = false, mirrored = false) {
    if (!this.#watch()) return;
    const now = this.#now();
    this.#expire(now);
    if (event) this.#verifyAt = 0;
    if (this.#inFlight || now < this.#retryAt || now < this.#verifyAt) return;
    this.#personal = { ...this.#personal, state: 'loading' };
    this.#start(now, false, mirrored && this.canMirror(), 'summary');
  }

  sample(manual = false, completedTurn = false, mirrored = false): QuotaView {
    if (!this.#watch()) return this.#view;
    const now = this.#now();
    if (this.#inFlight && this.#view.state === 'ready' && this.#view.refreshing) {
      const view = this.#view;
      if (now < view.checkedAt || now - this.#lastStart > refreshGraceMs) {
        this.#view = { state: 'loading' };
      } else if (resetAt(view.windows) <= now) {
        const windows = view.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
        this.#view = windows.length ? { ...view, windows } : { state: 'loading' };
      }
    }
    // A native ring is local to a single renderer. Only its calibration
    // signal crosses the bridge. Never publish a DOM value to other windows.
    const following = mirrored && this.canMirror();
    let dueAt = this.#next;
    if (following && this.#view.state === 'ready') {
      dueAt = resetAt(this.#view.windows);
    } else if (completedTurn && this.#view.state === 'ready' && this.#desktopReply === 'missing') {
      // Only accelerate the fallback when neither desktop source is available.
      dueAt = this.#next = Math.min(this.#next, this.#view.checkedAt + 30_000);
    }
    const due = now >= dueAt || now < this.#lastStart;
    const coolingDown = now >= this.#lastManual && now - this.#lastManual < 2500;
    if (!this.#inFlight && (due || (manual && !coolingDown))) {
      this.#start(now, manual, following);
    }
    return this.#view;
  }

  #start(now: number, manual: boolean, following: boolean, kind: ReadKind = 'quota') {
    const detailed = kind === 'details';
    if (manual) {
      this.#firstLookup = false;
      this.#lastManual = now;
    }
    this.#readingDetails = detailed;
    if (detailed) this.#lastDetailStart = now;
    if (this.#personal.checkedAt !== null) this.#personal = { ...this.#personal, state: 'loading' };
    this.#lastStart = now;
    const controller = new AbortController();
    this.#inFlight = controller;
    // Both manual and automatic refreshes keep the last valid numbers.
    // Identity changes clear the view in #check before we reach this point.
    const previous = this.#view;
    const valid = previous.state === 'ready' && now >= previous.checkedAt &&
      (following || now - previous.checkedAt <= fallbackMs + refreshGraceMs)
      ? previous.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now) : [];
    this.#view = previous.state === 'ready' && valid.length
      ? { ...previous, refreshing: true, windows: valid } : { state: 'loading' };
    void this.#load(this.#generation, controller, manual, kind);
  }

  #acceptAccount(account: VerifiedAccount | undefined, windows: QuotaWindow[], now: number, detailed: boolean) {
    this.#subject = account?.subject;
    this.#member = account?.member;
    // A legacy reply without an independently matched workspace must never
    // seed a reusable private summary or a comparison.
    const summary = this.#binding && this.#subject ? account?.personal : undefined;
    // A native startup pair supplies windows only. It cannot prove card
    // ownership or ordinary usage permission.
    if (summary) {
      const old = this.#personal;
      this.#personal = personalReading(summary, now, windows, this.#baseline);
      // A light read does not revoke still-valid expiry evidence.
      if (!detailed && old.availableCount === summary.availableCount && old.credits.length &&
          now < validUntil(old) && summary.details === 'missing') {
        this.#personal.credits = old.credits;
        this.#personal.details = old.details;
      }
      this.#verifyAt = now + 600_000;
      this.#retryAt = this.#verifyFailures = 0;
    } else {
      this.#personal = personalState('idle');
      this.#verifyAt = 0;
      this.#retryAt = this.#binding && this.#subject ? 0 : now + 120_000;
    }
    this.#baseline = this.#binding && this.#subject ? { count: summary?.availableCount ?? null, windows } : undefined;
    if (this.#pendingDetails) {
      this.#pendingDetails = false;
      if (this.#subject && this.#binding) {
        this.#personal = { ...this.#personal, state: 'loading' };
        this.#start(now, true, this.canMirror(), 'details');
      } else this.#personal = personalState('identity');
    }
  }

  async #load(generation: number, controller: AbortController, manual: boolean, kind: ReadKind) {
    const direct = manual || kind !== 'quota';
    const detailed = kind === 'details';
    let result: QuotaRead;
    const desktop = () => {
      if (generation !== this.#generation || !this.#startup || controller !== this.#inFlight) return;
      const age = this.#now() - this.#startup.at;
      if (age >= 0 && age <= 15_000) return this.#startup.snapshot;
    };
    try { result = await this.#source.read(controller.signal, direct ? undefined : desktop, detailed); }
    catch { result = { state: 'failed' }; }
    if (generation !== this.#generation) return;
    if (!this.#check() || generation !== this.#generation) {
      this.#changed?.();
      return;
    }
    const startup = direct ? undefined : desktop();
    this.#inFlight = undefined;
    this.#readingDetails = false;
    this.#firstLookup = false;
    this.#startup = undefined;
    const previousBinding = this.#binding;
    this.#binding = undefined;
    const now = this.#now();
    const binding = this.#source.binding?.();
    // Even two consistent CLI account reads can both belong to the
    // previous member of a shared workspace during a login transition.
    const owner = this.#desktopOwner;
    if ((result.state === 'ready' || result.verified) && owner && (binding !== owner.binding ||
        (owner.member && result.verified?.member !== owner.member))) {
      this.#source.reset?.();
      result = { state: 'identity' };
    }
    // A fresh connection can be the first evidence of a switch. Do not
    // carry the renderer's native usage calibration into the next account.
    const unboundFailure = result.state === 'identity' && !this.#generation && !owner &&
      !previousBinding && !this.#subject && !startup;
    if ((result.state === 'identity' && !unboundFailure) || result.state === 'signed-out' || result.state === 'unsupported' ||
        ((result.state === 'ready' || result.verified) && ((previousBinding && previousBinding !== binding) ||
          (this.#subject && this.#subject !== result.verified?.subject)))) {
      this.#generation++;
      this.#cacheAfter = now;
      this.#forgetPersonal();
      this.#lastManual = -Infinity;
      this.#desktopReply = 'missing';
    }
    if (result.state === 'ready') {
      const current = result.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
      if (current.length) {
        this.#binding = binding;
        // Account verification may finish after a push. Never undo the
        // newer observation or stamp it with the verification time.
        const prior = this.#snapshot();
        const keep = generation === this.#generation && prior.state === 'ready' && prior.fromCache &&
          prior.checkedAt >= this.#lastStart && now - prior.checkedAt < fallbackMs &&
          prior.windows.length === current.length && current.every((w, i) => {
            const live = prior.windows[i];
            return live && live.minutes === w.minutes && live.resetsAt === w.resetsAt && live.remaining <= w.remaining;
          });
        this.#view = keep ? { ...prior, refreshing: false } : { state: 'ready', windows: current, checkedAt: now };
        this.#desktopReply = keep || (startup && startup.binding === binding &&
          readWindows({ rateLimits: startup }, now).state === 'ready') ? 'current' : 'missing';
        this.#next = Math.min(this.#view.checkedAt + fallbackMs, resetAt(this.#view.windows));
        this.#failures = 0;
        this.#acceptAccount(result.verified, this.#view.windows, now, detailed);
        // A direct RPC without a summary must not create a per-poll loop.
        if (direct && !result.verified?.personal) this.#retryAt = now + 120_000;
        this.#changed?.();
        return;
      }
      result = { state: result.windows.length ? 'expired' : 'no-limits' };
    }
    const transient = ['network', 'timeout', 'failed', 'unavailable'].includes(result.state);
    if (transient && generation === this.#generation && previousBinding && this.#subject) {
      this.#binding = previousBinding;
      const queuedManual = this.#pendingDetails;
      this.#pendingDetails = false;
      this.#personal = { ...this.#personal, state: result.state };
      this.#retryAt = now + Math.min(600_000, 30_000 * 2 ** Math.min(this.#verifyFailures++, 5));
      this.#verifyAt = 0;
      const snapshot = this.#snapshot();
      if (kind !== 'quota' && snapshot.state === 'ready') {
        this.#view = { ...snapshot, refreshing: false };
        this.#next = Math.min(resetAt(snapshot.windows), Math.max(this.#next, this.#retryAt));
      } else {
        this.#view = { state: result.state };
        this.#next = this.#retryAt;
      }
      if (queuedManual) this.#start(now, true, this.canMirror(), 'details');
      this.#changed?.();
      return;
    }
    this.#view = { state: result.state };
    const retry = 15_000 * Math.pow(2, Math.min(this.#failures++, 3));
    this.#next = now + (['signed-out', 'unsupported', 'unavailable'].includes(result.state) ? 120_000 : retry);
    if (result.state === 'no-limits' && result.verified?.personal && binding) {
      this.#binding = binding;
      this.#acceptAccount(result.verified, [], now, detailed);
      this.#next = this.#verifyAt;
      this.#failures = 0;
    } else {
      this.#pendingDetails = false;
      this.#member = this.#subject = this.#baseline = undefined;
      this.#retryAt = this.#next;
      this.#verifyAt = 0;
      this.#personal = personalState(result.state, this.#personal.checkedAt);
    }
    this.#changed?.();
  }

  clear() {
    this.#unwatch?.();
    this.#unwatch = undefined;
    this.#desktopOwner = undefined;
    this.#stamp = undefined;
    this.#invalidate();
  }
}
