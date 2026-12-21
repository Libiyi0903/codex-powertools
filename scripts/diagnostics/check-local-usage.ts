// Offline benchmark. Only run by explicit command. No desktop, account or network calls.
// Each creator pair is read independently. Only anonymous, combined checksums are printed.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { codexHome } from '../../src/adapters/local-session/thread-index.ts';
import { localOwner, LocalIndex } from '../../src/adapters/local-session/usage-index.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import { LocalSession, localSource } from '../../src/backend/overview/local-usage-controller.ts';
import type { QuotaOwner } from '../../src/backend/quota/quota-controller.ts';

const now = process.argv[2] ? Date.parse(process.argv[2]) : Date.now();
if (!Number.isFinite(now)) throw new Error('Invalid date');
const salt = randomUUID(), home = codexHome();
const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true, allowExtension: false, timeout: 100 });
const sources: LocalIndex[] = [];
const owners: QuotaOwner[] = [];
try {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  for (const row of db.prepare('SELECT creator_account_id,creator_user_id FROM threads WHERE created_at < ? ' +
      'GROUP BY creator_account_id,creator_user_id ORDER BY count(*) DESC')
      .iterate(now / 1000)) {
    const { creator_account_id: account, creator_user_id: user } = row;
    if (typeof account === 'string' && typeof user === 'string' && user && account) {
      const owner = localOwner(salt, account, user);
      owners.push(owner);
      sources.push(new LocalIndex(home, salt, owner));
    }
  }
} finally { db.close(); }
const round = (v: number) => Math.round(v * 10) / 10;
for (const run of ['cold', 'warm1', 'warm2', 'warm3']) {
  const begin = performance.now();
  const diagnostics = {};
  const timeline = new Map<string, number[]>();
  let aggregate = 0, bytes = 0, estimated = 0, partial = false;
  const sum = { requests: 0, tokens: 0, input: 0, cache: 0, output: 0, priced: 0, children: 0, compactions: 0,
    guardians: 0, completed: 0, interrupted: 0, failed: 0 };
  for (const source of sources) {
    const data = await source.read(now, diagnostics);
    const t = performance.now();
    const view = summarizeLocal(data, now, now + 3600_000);
    aggregate += performance.now() - t;
    partial ||= view.partial;
    bytes += Buffer.byteLength(JSON.stringify(view));
    const w = view.ranges.week!;
    for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += w[k];
    for (const model of w.models) {
      const buckets = timeline.get(model.model) ?? Array<number>(32).fill(0);
      if (model.buckets.reduce((a, n) => a + n, 0) !== model.requests) throw new Error('Inconsistent model');
      model.buckets.forEach((n, i) => { buckets[i] = buckets[i]! + n; });
      timeline.set(model.model, buckets);
    }
    estimated += w.cost ?? 0;
    if (w.points.reduce((count, b) => count + b.requests, 0) !== w.requests ||
        w.heat.reduce((count, b) => count + b.tokens, 0) !== w.tokens) throw new Error('Inconsistent totals');
  }
  const models = [...timeline.values()].map(b => ({ requests: b.reduce((a, n) => a + n, 0),
    activeBuckets: b.filter(Boolean).length })).sort((a, b) => b.requests - a.requests);
  console.log(JSON.stringify({ run, owners: sources.length, partial, diagnostics, models, ...sum,
    estimate: sum.priced ? estimated.toFixed(2) : null, bytes, aggregateMs: round(aggregate),
    totalMs: round(performance.now() - begin), rssMiB: round(process.memoryUsage().rss / 1048576) }));
}

// Actual worker, one owner, current clock. Include startup, message transfer and
// JSON encoding. No real renderer or account services are started by this test.
const owner = owners[0];
if (owner) {
  let signal = Promise.withResolvers<void>();
  const session = new LocalSession(localSource(home, salt), () => signal.resolve());
  session.observe(1);
  const sample = (manual: boolean) => session.snapshot(owner, undefined, manual);
  const run = async (manual: boolean) => {
    signal = Promise.withResolvers<void>();
    const begin = performance.now();
    sample(manual);
    await signal.promise;
    const view = sample(false);
    if (view.local?.state !== 'ready') throw new Error('No worker result');
    JSON.stringify(view);
    return round(performance.now() - begin);
  };
  try {
    const coldMs = await run(false), refreshMs = await run(true);
    const times = Array.from({ length: 100 }, () => {
      const start = performance.now();
      JSON.stringify(sample(false));
      return performance.now() - start;
    }).sort((a, b) => a - b);
    console.log(JSON.stringify({ run: 'worker', coldMs, refreshMs, reopenP95Ms: +times[94]!.toFixed(3) }));
  } finally { session.clear(); }
}
