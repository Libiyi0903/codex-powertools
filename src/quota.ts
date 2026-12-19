// Public quota data contains only window measurements and state, never
// identifiers, credits, plan details or historical session rate_limits.
export type QuotaWindow = { minutes: number; remaining: number; resetsAt: number | null };
export type QuotaStatus = 'signed-out' | 'unsupported' | 'identity' | 'no-limits' | 'expired' |
  'unavailable' | 'network' | 'timeout' | 'failed';
export type QuotaResult = { state: 'ready'; windows: QuotaWindow[] } | { state: QuotaStatus };
export type QuotaView = { state: 'ready'; windows: QuotaWindow[]; checkedAt: number; refreshing?: boolean; mirrored?: boolean } |
  { state: 'loading' | QuotaStatus };
export type DesktopQuota = { binding: string; primary?: unknown; secondary?: unknown; pairedAt?: number };
export type QuotaSource = {
  read: (signal: AbortSignal, desktop?: () => DesktopQuota | undefined) => Promise<QuotaResult>;
  stamp: () => string;
  watch?: (changed: (force?: boolean) => void) => () => void;
  binding?: () => string | undefined;
  reset?: () => void;
};
export type QuotaMonitor = {
  readonly generation?: number;
  observe?: (identityChanged: boolean, snapshot?: DesktopQuota, owner?: string) => void;
  sample: (manual?: boolean, completedTurn?: boolean, mirrored?: boolean) => QuotaView;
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
    const remaining = Number((100 - used).toFixed(6));
    const prior = windows.get(minutes);
    if (prior && (prior.remaining !== remaining || prior.resetsAt !== resetsAt)) return { state: 'no-limits' };
    windows.set(minutes, { minutes, remaining, resetsAt });
  }
  if (!windows.size) return { state: expired ? 'expired' : 'no-limits' };
  return { state: 'ready', windows: [...windows.values()].sort((a, b) => a.minutes - b.minutes) };
}

const fallbackMs = 120_000;
const refreshGraceMs = 35_000; // Allow for CLI discovery and the bounded server request.
const resetAt = (windows: QuotaWindow[]) =>
  Math.min(...windows.map(w => w.resetsAt === null ? Infinity : w.resetsAt * 1000));

// One non-blocking source per assistant, shared by all bound windows. Slow
// quota I/O must never block the composer, its lease or a version handover.
export class QuotaService implements QuotaMonitor {
  readonly #source: QuotaSource;
  readonly #now: () => number;
  readonly #changed?: () => void;
  #stamp?: string;
  #view: QuotaView = { state: 'loading' };
  #generation = 0;
  #binding?: string;
  #desktopOwner?: string;
  #firstLookup = true;
  #startup?: { snapshot: DesktopQuota; at: number };
  #inFlight?: AbortController;
  #unwatch?: () => void;
  #next = 0;
  #desktopReply: 'missing' | 'current' | 'conflict' = 'missing';
  #failures = 0;
  #lastStart = -Infinity;
  #lastManual = -Infinity;

  constructor(source: QuotaSource, now = Date.now, changed?: () => void) {
    this.#source = source;
    this.#now = now;
    this.#changed = changed;
  }

  get generation() { return this.#generation; }

  #invalidate() {
    this.#firstLookup = false;
    this.#generation++;
    this.#binding = undefined;
    // File events can follow the desktop's new account reply. Only an
    // explicit desktop identity change or shutdown may forget that owner.
    this.#startup = undefined;
    this.#view = { state: 'loading' };
    this.#inFlight?.abort();
    this.#inFlight = undefined;
    this.#source.reset?.();
    this.#lastStart = this.#lastManual = -Infinity;
    this.#next = 0;
    this.#desktopReply = 'missing';
    this.#failures = 0;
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
  observe(identityChanged: boolean, snapshot?: DesktopQuota, owner?: string) {
    if (!identityChanged && !owner && !snapshot) return;
    if (!this.#check()) { this.#changed?.(); return; }
    const expected = this.#desktopOwner ?? this.#binding;
    if (identityChanged || (owner && expected && owner !== expected)) {
      this.#invalidate();
      this.#desktopOwner = owner;
      this.#changed?.();
      return;
    }
    if (owner) this.#desktopOwner = owner;
    if (!snapshot) return;
    if (this.#desktopOwner && this.#desktopOwner !== snapshot.binding) {
      this.#invalidate();
      this.#changed?.();
      return;
    }
    if (!this.#binding) {
      if (!this.#firstLookup || this.#view.state !== 'loading') return;
      const now = this.#now();
      this.#startup = { snapshot, at: now };
      if (this.#desktopOwner === snapshot.binding && snapshot.pairedAt !== undefined &&
          now >= snapshot.pairedAt && now - snapshot.pairedAt <= 15_000) {
        const result = readWindows({ rateLimits: snapshot }, now);
        if (result.state === 'ready') {
          this.#view = { ...result, checkedAt: now, refreshing: true };
          this.#changed?.();
        }
      }
      return;
    }
    if (snapshot.binding !== this.#binding) {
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
    this.#desktopReply = 'current';
    this.#next = Math.min(now + fallbackMs, resetAt(result.windows));
    this.#changed?.();
  }

  canMirror() {
    return !!this.#binding && this.#view.state === 'ready' && this.#desktopReply !== 'conflict';
  }

  sample(manual = false, completedTurn = false, mirrored = false): QuotaView {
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
    if (!this.#check()) return this.#view;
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
    if (!this.#inFlight && (due || (manual && now - this.#lastManual >= 2500))) {
      if (manual) {
        this.#firstLookup = false;
        this.#lastManual = now;
      }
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
      void this.#load(this.#generation, controller, manual);
    }
    return this.#view;
  }

  async #load(generation: number, controller: AbortController, manual: boolean) {
    let result: QuotaResult;
    const desktop = () => {
      if (generation !== this.#generation || !this.#startup || controller !== this.#inFlight) return;
      const age = this.#now() - this.#startup.at;
      if (age >= 0 && age <= 15_000) return this.#startup.snapshot;
    };
    try { result = await this.#source.read(controller.signal, manual ? undefined : desktop); }
    catch { result = { state: 'failed' }; }
    if (generation !== this.#generation) return;
    if (!this.#check() || generation !== this.#generation) {
      this.#changed?.();
      return;
    }
    const startup = manual ? undefined : desktop();
    this.#inFlight = undefined;
    this.#firstLookup = false;
    this.#startup = undefined;
    const previousBinding = this.#binding;
    this.#binding = undefined;
    const now = this.#now();
    const binding = this.#source.binding?.();
    if (result.state === 'ready' && this.#desktopOwner && binding !== this.#desktopOwner) {
      this.#source.reset?.();
      result = { state: 'identity' };
    }
    // A fresh connection can be the first evidence of a switch. Do not
    // carry the renderer's native usage calibration into the next account.
    if (result.state === 'identity' || result.state === 'signed-out' || result.state === 'unsupported' ||
        (result.state === 'ready' && previousBinding && previousBinding !== binding)) {
      this.#generation++;
      this.#lastManual = -Infinity;
      this.#desktopReply = 'missing';
    }
    if (result.state === 'ready') {
      const current = result.windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
      if (current.length) {
        this.#binding = binding;
        this.#view = { state: 'ready', windows: current, checkedAt: now };
        this.#desktopReply = startup && startup.binding === binding &&
          readWindows({ rateLimits: startup }, now).state === 'ready' ? 'current' : 'missing';
        this.#next = Math.min(now + fallbackMs, resetAt(current));
        this.#failures = 0;
        this.#changed?.();
        return;
      }
      result = { state: result.windows.length ? 'expired' : 'no-limits' };
    }
    this.#view = { state: result.state };
    const retry = 15_000 * Math.pow(2, Math.min(this.#failures++, 3));
    this.#next = now + (['signed-out', 'unsupported', 'unavailable'].includes(result.state) ? 120_000 : retry);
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
