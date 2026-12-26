import type { Gap, Observation, Reason, State, Wait, WaitStat } from './types.ts';
import { count, unionMs, type Range } from './statistics.ts';

export const freshness = 60_000;
const longWait = 300_000, noProgress = 600_000, recheck = 30_000;
const retention = 30 * 86_400_000;

// Same predicate for handoff and readback. Expiry is immutable and tied to
// the original transition; a later replay cannot renew a record.
export function currentWaitStat(stat: WaitStat, now: number): boolean {
  return !!stat && wait(stat.category) && stat.count === 1 && count(now) &&
    count(stat.durationMs) && stat.durationMs > 0 && count(stat.ended) &&
    stat.durationMs <= stat.ended && stat.ended <= now && count(stat.expires) &&
    stat.expires === stat.ended + retention && now < stat.expires;
}
export const terminal = (state: State) => state === 'completed' || state === 'failed' || state === 'interrupted';
const wait = (state: State): state is Wait => state === 'approval' || state === 'input' || state === 'child';

export function gapFor(s: Observation, now: number): Gap | null {
  if (!s.connected) return 'offline';
  if (!count(s.observed) || s.observed > now ||
      [s.started, s.since, s.progress, s.ended].some(t => t !== undefined &&
        (!count(t) || t > s.observed || t < (s.started ?? 0))) ||
      (s.ended !== undefined && !terminal(s.state))) return 'clock';
  if ((!terminal(s.state) || s.ended === undefined) && now - s.observed > freshness) return 'stale';
  if (s.state === 'unknown') return 'missing';
  return null;
}

function append(ranges: Range[], start: number, end: number) {
  if (end <= start) return;
  const last = ranges.at(-1);
  if (last && start === last[1]) last[1] = end;
  else ranges.push([start, end]);
}

// Only confirmed segments enter measured time. A status edge with an
// explicit time can close the last segment. Never fill a gap by subtraction.
export class Timeline {
  runs: Range[] = [];
  #user: Range[] = [];
  #child: Range[] = [];
  #first?: number;
  #previous?: Observation;
  #since?: number;
  #floor = 0;
  #quietFrom = 0;
  #progress?: number;
  #check?: number;
  #confirmed = false;
  #waitFrom?: number;
  #waitingFloor = 0;

  breakContinuity(now: number) {
    this.#floor = now;
    this.#previous = this.#since = this.#progress = this.#waitFrom = undefined;
    this.resetAlerts(now);
  }

  resetAlerts(now: number) {
    this.#quietFrom = now;
    this.#check = undefined;
    this.#confirmed = false;
  }

  #measure(state: State, from: number, until: number) {
    if (state === 'running' || state === 'tool') append(this.runs, from, until);
    if (state === 'input' || state === 'approval') append(this.#user, from, until);
    if (state === 'child') append(this.#child, from, until);
  }

  observe(s: Observation, gap: Gap | null, now: number, stats?: WaitStat[]) {
    if (gap) {
      this.breakContinuity(now);
      return;
    }
    const at = s.observed;
    if (this.#previous && at - this.#previous.observed > freshness) this.breakContinuity(at);
    const prev = this.#previous;
    if (prev && at <= prev.observed) return;
    const edge = terminal(s.state) ? s.ended : s.since;
    const same = prev?.state === s.state && (s.since === undefined || s.since === prev.since);
    const floor = Math.max(this.#floor, s.started ?? 0);
    const transition = edge !== undefined && edge >= (prev?.observed ?? floor) ? edge : undefined;
    if (prev && !same && transition !== undefined) {
      this.#measure(prev.state, prev.observed, transition);
      if (stats && prev.completeSignals && s.completeSignals && wait(prev.state) && this.#waitFrom !== undefined) {
        const stat: WaitStat = {category: prev.state, count: 1, durationMs: transition - this.#waitFrom,
          ended: transition, expires: transition + retention};
        if (currentWaitStat(stat, now)) stats.push(stat);
      }
    }
    if (!same) {
      this.#since = Math.max(floor, transition ?? at);
      this.#waitFrom = wait(s.state) && transition !== undefined ? transition : undefined;
      this.resetAlerts(!prev && !this.#floor ? s.since ?? floor : this.#since);
    }
    this.#first ??= this.#since ?? at;
    const from = same && prev ? prev.observed : this.#since ?? at;
    this.#measure(s.state, from, at);
    if (s.progress !== this.#progress) {
      // Missing/regressed progress is a break in evidence, not inactivity.
      this.resetAlerts(s.progress === undefined || s.progress < (this.#progress ?? 0)
        ? at : Math.max(this.#quietFrom, s.progress));
      this.#progress = s.progress;
    }
    if (prev?.plan && s.plan && prev.plan.total === s.plan.total && s.plan.done > prev.plan.done &&
        count(s.plan.done) && count(s.plan.total) && s.plan.done <= s.plan.total) {
      this.resetAlerts(at);
    }
    if (prev && !prev.completeSignals) {
      this.#waitingFloor = at;
      this.resetAlerts(at);
    }
    this.#previous = s;
  }

  reason(s: Observation, childActive: boolean, waiting: boolean, enabledAt: number, lastActivity: number): Reason | null {
    if (s.state === 'blocked') return 'blocked';
    const at = s.observed;
    if (!waiting || !s.completeSignals || !this.#previous) {
      this.resetAlerts(at);
      return null;
    }
    if (s.state === 'approval' || s.state === 'input') {
      return at - Math.max(this.#since ?? at, enabledAt, this.#waitingFloor) >= longWait ? s.state : null;
    }
    if (s.state !== 'running' || childActive || s.progress === undefined) {
      this.resetAlerts(at);
      return null;
    }
    if (lastActivity > this.#quietFrom) this.resetAlerts(lastActivity);
    if (at - Math.max(s.progress, this.#quietFrom, enabledAt) < noProgress) return null;
    this.#check ??= at;
    if (at - this.#check >= recheck) this.#confirmed = true;
    return this.#confirmed ? 'stalled' : null;
  }

  read(s: Observation, gap: Gap | null, verified: boolean) {
    if (!verified) return {elapsedMs: null, observedOnly: false, runMs: null, userMs: null, childMs: null,
      stateMs: null, unknownMs: null};
    const from = s.started ?? this.#first;
    const end = terminal(s.state) ? s.ended : s.observed;
    const elapsedMs = gap === 'clock' || from === undefined || end === undefined || end < from ? null : end - from;
    const runMs = unionMs(this.runs), userMs = unionMs(this.#user), childMs = unionMs(this.#child);
    return {
      elapsedMs, observedOnly: s.started === undefined, runMs, userMs, childMs,
      stateMs: !gap && this.#since !== undefined && !terminal(s.state) ? s.observed - this.#since : null,
      unknownMs: elapsedMs === null ? null : Math.max(0, elapsedMs - (runMs ?? 0) - (userMs ?? 0) - (childMs ?? 0)),
    };
  }
}
