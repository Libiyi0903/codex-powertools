import { randomUUID } from 'node:crypto';
import type { ExtensionScope } from '../../contracts/enhancements.ts';
import { family, group, matches, newest, type Reading } from './snapshot.ts';
import { count, key, toolTime, unionMs, usage, unknownUsage } from './statistics.ts';
import { freshness, gapFor, terminal, Timeline } from './timeline.ts';
import type { Coverage, Observation, Options, Source, TaskRow, TaskView, WaitStat } from './types.ts';

export { currentWaitStat } from './timeline.ts';
export type { Coverage, Observation, Options, TaskRow, TaskView, WaitStat } from './types.ts';

function empty(status: TaskView['status']): TaskView {
  return {version: 1, status, rows: [], attentionCount: 0, sidebarCount: 0,
    coverage: {local: {status: 'unavailable'}, dot: {status: 'unavailable'}},
    totals: {...unknownUsage(), completed: 0, failed: 0, interrupted: 0, excluded: 0}};
}

function label(text: unknown, fallback: string) {
  // Display labels only. Never derive a project from a raw directory path.
  return key(text) && !/[\\/\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(text) &&
    !/\S+@\S+|\b[\da-f]{32,}\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(text)
    ? text.trim().slice(0, 128) : fallback;
}

function sourceCoverage(source: Source, options: Options, readings: Map<string, Reading>, now: number) {
  const given = options.coverage?.[source];
  let observed: number | undefined;
  for (const {sample, conflict} of readings.values()) {
    if (sample.source === source && !conflict && sample.connected && sample.observed <= now) {
      observed = Math.max(observed ?? 0, sample.observed);
    }
  }
  const at = given?.observed;
  const result: Coverage = {status: observed === undefined ? 'unavailable' : 'partial', observed};
  if (!given) return result;
  if (given.status === 'unavailable') result.status = 'unavailable';
  if (count(at) && at <= now) {
    result.observed = at;
    if (now - at > freshness) result.status = 'unavailable';
    else if (given.status === 'verified' || given.status === 'partial') {
      result.status = given.status;
      if (source === 'local') {
        if (count(given.windows)) result.windows = given.windows;
        if (count(given.panes)) result.panes = given.panes;
      }
    }
  }
  return result;
}

type Entry = { reading: Reading; timeline: Timeline; handle: string; ordinal: number };
type Target = { key: string; source: Source; observed: number };
type Frame = { view: TaskView; stats: WaitStat[] };

// One instance per verified workspace + member generation. Inputs are full
// snapshots by default. A delta must contain a complete reading per changed
// execution. No I/O, subscription, timers, or interaction with idle sampling.
export function createTaskCenter(binding: ExtensionScope, lifecycle: { resumed?: boolean } = {}) {
  const owner = { ...binding };
  const entries = new Map<string, Entry>();
  const targets = new Map<string, Target>();
  let last = -1, ordinal = 0, waiting = true;
  let enabledAt = lifecycle.resumed ? binding.now : 0;
  let disposed = false;

  function dispose() {
    entries.clear();
    targets.clear();
    disposed = true;
  }

  function valid(scope: ExtensionScope | null): scope is ExtensionScope {
    return !disposed && owner.version === 1 && count(owner.now) && !!scope && scope.version === 1 &&
      matches(owner, scope) && count(scope.now);
  }

  // The host must still verify the open window, pane, execution, permission
  // and draft safety on the user gesture. A handle is not a routing string.
  function resolve(scope: ExtensionScope | null, handle: string) {
    const target = targets.get(handle);
    if (!valid(scope) || !target || scope.now < last || scope.now - target.observed > freshness) return null;
    return {key: target.key, source: target.source};
  }

  function update(scope: ExtensionScope | null, samples: readonly Observation[], options: Options = {}): Frame {
    if (options.enabled === false || (options.flags && options.flags.tasks !== true)) {
      dispose();
      return { view: empty('off'), stats: [] };
    }
    if (!valid(scope)) {
      dispose();
      return {view: empty('identity'), stats: []};
    }
    const now = scope.now;
    if (now < last) {
      dispose();
      return {view: empty('identity'), stats: []};
    }
    const view = empty('ready'), stats: WaitStat[] = [];
    const alerts = options.flags === undefined || options.flags.waiting === true;
    if (alerts !== waiting) enabledAt = now;
    waiting = alerts;
    last = now;
    const previousTargets = new Map(targets);
    targets.clear();

    const groups = group(owner, samples);
    if (options.mode !== 'delta') {
      for (const name of entries.keys()) if (!groups.has(name)) entries.delete(name);
    }
    for (const [name, copies] of groups) {
      const prev = entries.get(name);
      const reading = newest(copies, prev && prev.reading.sample.observed <= now ? prev.reading : undefined);
      if (prev) prev.reading = reading;
      else entries.set(name, { reading, timeline: new Timeline(), handle: randomUUID(), ordinal: ++ordinal });
    }
    const readings = new Map([...entries].map(([name, entry]) => [name, entry.reading]));
    const {parents, excluded} = family(readings);
    for (const source of ['local','dot'] as const) {
      view.coverage[source] = sourceCoverage(source, options, readings, now);
    }
    const rows = new Map<string, TaskRow>();
    const items = new Map<TaskRow, Entry>();
    const counted: Observation[] = [];
    for (const [name, entry] of entries) {
      const {reading: {sample: s, conflict, mirrored}, timeline, handle} = entry;
      const relation = s.proof?.relation === 'thread-only' ? 'thread-only'
        : excluded.has(name) ? 'uncertain' : 'verified';
      const gap = conflict ? 'conflict' : gapFor(s, now) ??
        (view.coverage[s.source].status === 'unavailable' ? 'missing' : null);
      const verified = relation === 'verified';
      const state = gap ? 'unknown' : s.state;
      const plan = s.plan;
      timeline.observe(s, verified ? gap : 'missing', now, options.recordWaits === true ? stats : undefined);
      const metrics = timeline.read(s, gap, verified);
      const amounts = verified && gap !== 'clock' ? usage([s]) : unknownUsage();
      if (verified && gap !== 'clock') {
        counted.push(s);
        if (state === 'completed' || state === 'failed' || state === 'interrupted') view.totals[state]++;
      } else view.totals.excluded++;
      const row: TaskRow = {
        handle, source: s.source, mirrored, relation, state, gap, observed: s.observed,
        completeSignals: verified && !gap && s.completeSignals === true,
        title: label(s.title, (s.source === 'local' ? '本机任务 ' : 'Dot 任务 ') + entry.ordinal),
        project: label(s.project, '未归属'),
        target: verified && !gap && s.canLocate && now - s.observed <= freshness ? 'self' : null,
        ...metrics, ...amounts,
        toolsMs: verified && !gap ? toolTime(s) : null,
        progress: verified && !gap && count(s.progress) ? s.progress : null,
        plan: verified && !gap && plan && count(plan.done) && count(plan.total) &&
          plan.total > 0 && plan.done <= plan.total ? {done: plan.done, total: plan.total} : null,
        reason: null, attention: false, children: [], inclusive: {...amounts, runMs: metrics.runMs},
      };
      if (row.target) targets.set(handle, {key: s.key, source: s.source, observed: s.observed});
      rows.set(name, row);
      items.set(row, entry);
    }
    for (const [name, row] of rows) {
      const parent = rows.get(parents.get(name) ?? '');
      if (!parent) view.rows.push(row);
      else {
        parent.children.push(row);
        const fallback = targets.get(parent.handle);
        if (!row.target && !row.gap && now - row.observed <= freshness && fallback && parent.target === 'self') {
          targets.set(row.handle, {...fallback, observed: Math.min(row.observed, fallback.observed)});
          row.target = 'parent';
        }
      }
    }

    // A delayed click must never change destination, including when a
    // previously hidden child gains direct navigation instead of fallback.
    for (const [row, entry] of items) {
      const before = previousTargets.get(row.handle), after = targets.get(row.handle);
      if (before && (before.key !== after?.key || before.source !== after.source || now - before.observed > freshness)) {
        targets.delete(row.handle);
        row.handle = entry.handle = randomUUID();
        if (after) targets.set(row.handle, after);
      }
    }

    function compare(row: TaskRow): Entry[] {
      const entry = items.get(row)!;
      const related = [entry, ...row.children.flatMap(compare)];
      const sample = entry.reading.sample;
      if (row.children.length) {
        const samples = related.map(t => t.reading.sample);
        const clock = sample.proof?.clock ?? sample.source;
        const comparable = samples.every(s => (s.proof?.clock ?? s.source) === clock);
        const timed = related.every(t => gapFor(t.reading.sample, now) !== 'clock');
        row.inclusive = { ...(timed ? usage(samples) : unknownUsage()),
          runMs: timed && comparable ? unionMs(related.flatMap(t => t.timeline.runs)) : null };
      }
      if (!row.gap && row.relation === 'verified') {
        let lastActivity = 0;
        if (row.toolsMs !== null) {
          for (const call of sample.proof?.tools ?? []) lastActivity = Math.max(lastActivity, call.end);
        }
        for (const child of related.slice(1)) {
          const c = child.reading.sample;
          if (terminal(c.state) && count(c.ended) && c.ended <= sample.observed) {
            lastActivity = Math.max(lastActivity, c.ended);
          }
        }
        row.reason = entry.timeline.reason(sample, row.children.some(c => !terminal(c.state)), waiting, enabledAt, lastActivity);
      }
      row.attention = !!row.reason || row.children.some(c => c.attention);
      return related;
    }
    for (const row of view.rows) {
      compare(row);
      if (row.attention) view.attentionCount++;
    }
    Object.assign(view.totals, usage(counted));
    if (!options.flags || options.flags.sidebar === true) view.sidebarCount = view.attentionCount;
    return { view, stats };
  }

  return {update, resolve, dispose};
}
