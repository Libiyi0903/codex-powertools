import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import type { LocalResponse } from '../../src/contracts/local-usage.ts';
import { render } from '../statusline/render.ts';

// Fixed, synthetic inputs. No dependency on a live account, client or system clock.
const now = new Date(2026, 0, 20, 12).getTime();
const rows: LocalResponse[] = Array.from({ length: 10_000 }, (_, i) => ({
  model: 'gpt-6.3-astra', at: now - (i + 1) * 3000, input: 100, cache: 50, output: 5, writes: 0,
  guardian: false, child: false, compaction: false, origin: i % 2 === 0 ? 'cli' : 'desktop',
}));

function aggregate() {
  const result = summarizeLocal({ responses: rows, turns: [], partial: false }, now, undefined, true);
  assert.equal(result.ranges.week?.tokens, 1_050_000);
  assert.equal(result.byOrigin?.desktop.week?.requests, 5000);
  assert.equal(result.byOrigin?.cli.week?.requests, 5000);
}

function footer() {
  const snapshot = { thread: { id: 'test', workspace: { cwd: '/test/robot_ws' }, model: { id: 'model' },
    usage: { context: { used_percentage: 54 }, total: { output_tokens: 12400 } } } };
  const branch = { kind: 'branch', name: 'feature/robot-arm/calibrate-left-joint', changed: 2 } as const;
  for (let i = 0; i < 1000; i++) {
    const view = render(snapshot, 'standard', branch, i % 2 ? 120 : 60);
    assert(view);
  }
}

function budget(benchmark: string, measure: () => void, maxMs: number) {
  measure(); // Warm up the JIT before sampling.
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now();
    measure();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  const median = samples[3]!;
  console.log(JSON.stringify({ benchmark, medianMs: Math.round(median), samplesMs: samples.map(Math.round), maxMs }));
  assert(median < maxMs, benchmark + ' exceeded its regression budget');
}
budget('10k-local-responses-by-origin', aggregate, 250);
budget('1k-narrow-and-wide-footers', footer, 500);
