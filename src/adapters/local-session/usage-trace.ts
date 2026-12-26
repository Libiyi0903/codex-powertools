import type { UsageRow } from './usage-records.ts';

export function sameUsageRow(x: UsageRow, y: UsageRow) {
  return x.child === y.child && x.turn === y.turn && x.at === y.at && x.input === y.input &&
    x.cache === y.cache && x.output === y.output && x.writes === y.writes && x.model === y.model;
}

// Each instance tracks one task turn. Ambiguous usage must not produce a
// partial total, and a guardian identified after its usage must be excluded.
export class UsageTrace {
  readonly #ids = new Map<string, UsageRow>();
  readonly #guardians = new Set<string>();
  #broken = false;

  guardian(id: string) {
    if (this.#guardians.size >= 32768) this.#broken = true;
    else this.#guardians.add(id);
  }

  record(row: UsageRow) {
    if (this.#broken) return;
    const previous = this.#ids.get(row.id);
    if (previous) {
      if (!sameUsageRow(previous, row)) this.#broken = true;
      return;
    }
    if (this.#ids.size >= 32768) { this.#broken = true; return; }
    this.#ids.set(row.id, row);
  }

  turnUsage(turnId: string, identify: (id: string) => string) {
    if (this.#broken) return;
    let tokens = 0;
    const details: { id: string; input: number; output: number }[] = [];
    for (const entry of this.#ids.values()) {
      if (entry.turn !== turnId || this.#guardians.has(entry.id)) continue;
      details.push({ id: identify(entry.id), input: entry.input, output: entry.output });
      tokens += entry.input + entry.output;
    }
    if (details.length && Number.isSafeInteger(tokens)) return { tokens, responses: details.length, details };
  }
}
