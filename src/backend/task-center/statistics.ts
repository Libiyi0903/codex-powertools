import type { Observation, Usage } from './types.ts';

export type Range = [number, number];
export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function key(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Half-open ranges. Completion order is not start order.
export function unionMs(ranges: readonly Range[]): number | null {
  if (!ranges.length) return null;
  let until = 0, ms = 0;
  for (const [start, end] of [...ranges].sort((a,b) => a[0] - b[0])) {
    ms += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return ms;
}

export function toolTime(sample: Observation) {
  const calls = new Map<string, Range>();
  for (const { id, start, end } of sample.proof?.tools ?? []) {
    if (!key(id) || !count(start) || !count(end) || start > end ||
        start < (sample.started ?? 0) || end > (sample.ended ?? sample.observed)) return null;
    const prev = calls.get(id);
    if (prev && (prev[0] !== start || prev[1] !== end)) return null;
    calls.set(id, [start, end]);
  }
  return unionMs([...calls.values()]);
}

export function unknownUsage(): Usage {
  return { tokens: null, responses: null };
}

// A missing value never contributes a fabricated zero. Identified response
// sets are unioned before counting. v1 summaries have the disjointness
// guarantee described in Observation (including wrt identified responses).
export function usage(samples: readonly Observation[]): Usage {
  if (!samples.length) return unknownUsage();
  const unique = new Map<string, [number, number]>();
  let tokens = 0, responses = 0;
  for (const s of samples) {
    if (s.proof?.usage === undefined) {
      tokens += count(s.tokens) ? s.tokens : NaN;
      responses += count(s.responses) ? s.responses : NaN;
      continue;
    }
    for (const {id, input, output, guardian, snapshot} of s.proof.usage) {
      if (guardian || snapshot) continue;
      if (!key(id) || !count(input) || !count(output)) return unknownUsage();
      const prev = unique.get(id);
      if (prev) {
        if (prev[0] !== input || prev[1] !== output) return unknownUsage();
        continue;
      }
      unique.set(id, [input, output]);
      responses++;
      tokens += input + output; // input already includes cached input
    }
  }
  return { tokens: count(tokens) ? tokens : null, responses: count(responses) ? responses : null };
}
