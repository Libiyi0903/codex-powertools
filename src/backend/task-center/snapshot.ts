import type { ExtensionScope } from '../../contracts/enhancements.ts';
import type { Observation, State } from './types.ts';
import { count, key } from './statistics.ts';
import { terminal } from './timeline.ts';

const states: State[] = ['running', 'approval', 'input', 'tool', 'child', 'blocked', 'completed',
  'failed', 'interrupted', 'unknown'];

export function matches(a: ExtensionScope, b: Pick<ExtensionScope, 'scope' | 'generation'>) {
  return key(a.scope) && count(a.generation) && a.scope === b.scope && a.generation === b.generation;
}

export function group(binding: ExtensionScope, samples: readonly Observation[]) {
  const groups = new Map<string, Observation[]>();
  for (const s of samples) {
    if (!s || !key(s.key) || !['local', 'dot'].includes(s.source) || !states.includes(s.state) ||
        !count(s.observed) || (s.proof?.binding !== undefined && !matches(binding, s.proof.binding))) continue;
    const local = s.source === 'dot' && key(s.proof?.localMirrorOf);
    const id = local ? s.proof!.localMirrorOf! : s.key;
    const name = (local ? 'local' : s.source) + ':' + id;
    const list = groups.get(name) ?? [];
    list.push(s);
    groups.set(name, list);
  }
  return groups;
}

export type Reading = { sample: Observation; conflict: boolean; ambiguous: boolean; mirrored: boolean };

// Merge a batch only at its latest observation. Repeated panes cannot
// constitute a second review, nor can a late completion clear another turn.
export function newest(copies: Observation[], previous?: Reading): Reading {
  const at = copies.reduce((n,s) => Math.max(n,s.observed), 0);
  const old = previous?.sample;
  if (old && old.observed > at) return previous;
  const current = copies.filter(s => s.observed === at);
  const latest = current.find(s => s.source === 'local') ?? current[0]!;
  const sample = { ...latest };
  const mirrored = copies.some(s => s.source === 'dot' && key(s.proof?.localMirrorOf));
  const peers = old?.observed === at ? [...current, old] : current;
  const parents = new Set([...copies.map(s => s.parent), old?.parent].filter(key));
  let conflict = !!previous?.conflict && old?.observed === at;
  let ambiguous = !!previous?.ambiguous || parents.size > 1 ||
    copies.some(s => s.proof?.relation === 'uncertain' || (s.parent !== undefined && !key(s.parent)));
  if (old && !previous?.conflict) {
    if (terminal(old.state) && old.state !== sample.state) conflict = true;
    if (old.started !== undefined && sample.started !== undefined && old.started !== sample.started) conflict = true;
    sample.started ??= old.started;
  }
  for (const s of peers) {
    if (sample.state !== s.state || sample.connected !== s.connected) conflict = true;
    if (sample.proof?.relation !== s.proof?.relation) ambiguous = true;
    sample.completeSignals &&= s.completeSignals === true;
    for (const field of ['started','ended','since','progress','tokens','responses'] as const) {
      if (s[field] === undefined) continue;
      if (sample[field] !== undefined && sample[field] !== s[field]) conflict = true;
      sample[field] = s[field];
    }
    if (s.proof?.usage && s !== latest && s !== old) {
      // Verified mirror sets may overlap. The union rejects contradictory
      // counts for the same response rather than picking a higher estimate.
      sample.proof = { ...sample.proof, usage: [...(sample.proof?.usage ?? []), ...s.proof.usage] };
    }
  }
  sample.canLocate = current.some(s => s.canLocate === true && s.key === sample.key && s.source === sample.source);
  if (parents.size === 1 && !sample.parent) ambiguous = true;
  return { sample, conflict, ambiguous, mirrored };
}

// A raw key collision between unmapped hosts is not a mirror proof.
// Resolve only single, acyclic parent paths with a verified root.
export function family(readings: Map<string, Reading>) {
  const names = new Map<string, string | null>();
  const excluded = new Set<string>();
  for (const [name, item] of readings) {
    const s = item.sample;
    if (item.ambiguous || item.conflict || s.proof?.relation) excluded.add(name);
    const id = s.proof?.localMirrorOf ?? s.key;
    const other = names.get(id);
    if (other !== undefined) {
      excluded.add(name);
      if (other) excluded.add(other);
      names.set(id, null);
    } else names.set(id, name);
  }
  const parents = new Map<string, string>();
  for (const [name, {sample}] of readings) {
    if (sample.parent === undefined) continue;
    const parent = names.get(sample.parent);
    if (parent) parents.set(name, parent);
    else excluded.add(name);
  }
  for (const name of parents.keys()) {
    const path = new Set<string>();
    let next: string | undefined = name;
    while (next) {
      if (excluded.has(next) || path.has(next) || path.size >= 64) {
        excluded.add(name);
        break;
      }
      path.add(next);
      next = parents.get(next);
    }
  }
  for (const name of excluded) parents.delete(name);
  return { parents, excluded };
}
