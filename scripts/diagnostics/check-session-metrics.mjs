// Deliberate, one-shot comparison for the thread that invoked this command.
// The diagnostic reference is independent of the incremental reader. No raw values,
// file paths or identifiers go into the report.
import { stat } from 'node:fs/promises';
import { summarize } from './probe-session-record.mjs';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';

async function verify() {
  const id = process.env.CODEX_THREAD_ID;
  if (!id) throw new Error('No active thread');
  const result = await resolveThread(id);
  if (result.state !== 'bound') throw new Error('Not bound');
  const { workspace } = result;
  const reader = new MetricsReader(workspace);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await stat(workspace.rollout);
    let m;
    const max = 2 + Math.ceil(before.size / (2 * 1024 * 1024));
    for (let i = 0; i < max; i++) {
      m = await reader.read();
      if (m !== 'loading') break;
    }
    if (!m || typeof m === 'string') throw new Error('No sample');
    const lines = createInterface({
      input: createReadStream(workspace.rollout, { end: before.size - 1 }), crlfDelay: Infinity,
    });
    const ref = await summarize(lines, id);
    const stable = JSON.stringify(await reader.read()) === JSON.stringify(m);
    const after = await stat(workspace.rollout);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) continue;
    if (ref.last?.input_tokens == null || !ref.total || !ref.windowTokens) throw new Error('No native usage');
    const parts = Object.values(m.breakdown ?? {});
    const checks = {
      window: m.window === ref.windowTokens,
      used: m.used === Math.min(ref.last.input_tokens, ref.windowTokens),
      input: m.last?.input === ref.last.input_tokens,
      cached: m.last?.cached === ref.last.cached_input_tokens,
      output: m.last?.output === ref.last.output_tokens,
      total: m.total?.total === ref.total.total_tokens,
      totalInput: m.total?.input === ref.total.input_tokens,
      totalCached: m.total?.cached === ref.total.cached_input_tokens,
      totalOutput: m.total?.output === ref.total.output_tokens,
      compactions: m.compactions === Math.max(...Object.values(ref.compactionEvidence)),
      turns: m.turns === ref.finishedTurns,
      firstToken: m.firstTokenMs === ref.latestCompletedTurnTtftMs,
      speed: (m.speed === null ? null : Math.round(m.speed * 100) / 100) === ref.latestTimedMessageApproxTps,
      breakdown: parts.reduce((a, b) => a + b, 0) === m.used,
      categories: parts.length === (m.used ? 9 : 0) && parts.every(v => Number.isSafeInteger(v) && v >= 0),
      stable,
    };
    const failed = Object.keys(checks).filter(name => !checks[name]);
    return { passed: !failed.length && !m.partial, checks: Object.keys(checks).length, failed,
      partial: m.partial, hasBreakdown: !!m.breakdown, trendPoints: m.trend.length };
  }
  throw new Error('Busy');
}
try {
  const report = await verify();
  console.log(JSON.stringify(report));
  if (!report.passed) process.exitCode = 1;
} catch {
  console.error('需要可读取的当前 Codex 本地会话和完整的 token_count 记录。请在日志写入稳定后复核。');
  process.exitCode = 1;
}
