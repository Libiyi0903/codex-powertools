import { isUsageCount } from '../../contracts/usage-count.ts';
import type { LocalBucket, LocalDataset, LocalOrigin, LocalRanges, LocalResponse, LocalSummary, LocalTurn, LocalView } from '../../contracts/local-usage.ts';

const day = 86_400_000, slots = 32, heatSlots = 53 * 7;
const priceDate = '2026-12-21';
// Standard API equivalents at the snapshot date, not the subscription's billing route.
// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/models/gpt-6.2-astra
// https://developers.openai.com/api/docs/models/gpt-6-astra
// Integer cents / 1M tokens: new input, cache read, output. Never match model prefixes.
type Rate = [number, number, number];
const rates = new Map<string, Rate>([
  ['gpt-6.3-astra', [800, 40, 4000]],
  ['gpt-6.2-astra', [800, 40, 4000]],
  ['gpt-6-astra', [1000, 100, 5000]],
  ['gpt-6.2-sol', [200, 10, 1000]],
  ['gpt-6.1-terra', [100, 5, 500]],
  ['gpt-6-luna', [10, 1, 50]],
]);

function price(row: LocalResponse): number | null {
  // A cache write count alone cannot identify the write retention rate.
  if (row.writes !== 0 || !row.model) return null;
  const rate = rates.get(row.model);
  if (!rate) return null;
  // The full prompt, including cache hits, selects the tier for the entire response.
  const long = row.input > 272_000;
  const prompt = (row.input - row.cache) * rate[0] + row.cache * rate[1];
  const output = row.output * rate[2];
  const amount = long ? prompt * 2 + output * 1.5 : prompt + output;
  return Number.isSafeInteger(amount) ? amount : null;
}

function midnight(ms: number, offset = 0) {
  const local = new Date(ms);
  return new Date(local.getFullYear(), local.getMonth(), local.getDate() + offset).getTime();
}

function bucket(start: number, end: number): LocalBucket {
  return { start, end, requests: 0, tokens: 0, cost: null, priced: 0 };
}

function add(target: LocalBucket, tokens: number, amount: number | null) {
  target.requests++;
  target.tokens += tokens;
  if (amount !== null) {
    target.priced++;
    target.cost = (target.cost ?? 0) + amount;
  }
}

type PricedResponse = { row: LocalResponse; amount: number | null };
function summarizeRange(responses: PricedResponse[], turns: LocalTurn[], start: number, end: number): LocalSummary {
  const width = end - start;
  const index = (at: number, count = slots) => Math.floor((at - start) * count / width);
  function intervals(count: number) {
    // First integer millisecond that maps to this slot, including uneven splits.
    const boundary = (i: number) => start + Math.ceil(width * i / count);
    return Array.from({ length: count }, (_, i) => bucket(boundary(i), boundary(i + 1)));
  }
  const points = intervals(slots), heat = intervals(heatSlots);
  const models = new Map<string, LocalSummary['models'][number]>();
  const result: LocalSummary = {
    ...bucket(start, end), points, heat, input: 0, cache: 0, output: 0,
    children: 0, compactions: 0, guardians: 0, completed: 0, failed: 0, interrupted: 0,
    models: [], errors: [],
    turnBuckets: Array.from({ length: slots }, () => ({ completed: 0, failed: 0, interrupted: 0 })),
  };
  // The same filtered events drive cards, sparklines and model rows.
  // A Codex usage event proves activity only, even when its output is positive.
  for (const { row, amount } of responses) {
    if (row.at < start || row.at >= end) continue;
    if (row.guardian) { result.guardians++; continue; }
    const tokens = row.input + row.output, slot = index(row.at);
    add(result, tokens, amount);
    add(points[slot]!, tokens, amount);
    add(heat[index(row.at, heatSlots)]!, tokens, amount);
    result.input += row.input;
    result.cache += row.cache;
    result.output += row.output;
    if (row.child) result.children++;
    if (row.compaction) result.compactions++;
    const model = row.model || '未知模型';
    let entry = models.get(model);
    if (!entry) {
      entry = { model, requests: 0, tokens: 0, buckets: Array<number>(slots).fill(0) };
      models.set(model, entry);
    }
    entry.requests++;
    entry.tokens += tokens;
    entry.buckets[slot]!++;
  }
  if (!Number.isSafeInteger(result.tokens) || !Number.isSafeInteger(result.cost ?? 0)) {
    throw new RangeError('Local usage exceeds integer precision');
  }
  // Keep exact fixed-point totals until all requests have been added. No priced rows
  // means unknown for that bucket, even when a neighbouring bucket has prices.
  for (const b of [result, ...points, ...heat]) {
    if (b.cost !== null) b.cost /= 100_000_000;
  }
  result.models = [...models.values()].sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)).slice(0, 8);
  for (const { at, status, durationMs, error, model } of turns) {
    if (at < start || at >= end) continue;
    result[status]++;
    result.turnBuckets[index(at)]![status]++;
    if (status === 'failed') result.errors.push({ at, status, durationMs, error, model });
  }
  result.errors.sort((a, b) => b.at - a.at);
  if (result.errors.length > 50) result.errors.length = 50;
  return result;
}

// The reader has already isolated the creator, deduplicated response IDs,
// removed approval-only turns and allowlisted the error categories and model labels.
export function summarizeLocal(data: LocalDataset, now: number, resetMs?: number, split = false): Extract<LocalView, { state: 'ready' }> {
  if (!isUsageCount(now) || !Number.isFinite(midnight(now))) throw new RangeError('Invalid local usage cutoff');
  // Six extra days let the latest 7-day view end at the start of the 30-day range.
  const earliest = midnight(now, -35), month = midnight(now, -29), week = midnight(now, -6);
  let latest = -Infinity, partial = data.partial;
  const missing = [...(data.missingUsageAt ?? [])];
  const responses: PricedResponse[] = [];
  for (const row of data.responses) {
    if (!isUsageCount(row.at) || !isUsageCount(row.input) || !isUsageCount(row.output) || !isUsageCount(row.cache) ||
        row.cache > row.input || !Number.isSafeInteger(row.input + row.output)) {
      if (isUsageCount(row.at) && !row.guardian) missing.push(row.at);
      else partial = true;
      continue;
    }
    if (row.at < earliest || row.at >= now) continue;
    if (!row.guardian && row.at >= month) latest = Math.max(latest, row.at);
    responses.push({ row, amount: row.guardian ? null : price(row) });
  }
  const turns = data.turns.filter(turn => {
    if (!isUsageCount(turn.at) || !['completed', 'failed', 'interrupted'].includes(turn.status)) {
      partial = true;
      return false;
    }
    if (turn.at < earliest || turn.at >= now) return false;
    if (turn.at >= month) latest = Math.max(latest, turn.at);
    return true;
  });
  // Pin interval boundaries before selecting an origin. In particular, the
  // latest recorded day must not move when switching from merged to CLI.
  function rangesFor(origin?: LocalOrigin): LocalRanges {
    const events = origin ? responses.filter(({row}) => (row.origin ?? 'unknown') === origin) : responses;
    const outcomes = origin ? turns.filter(t => (t.origin ?? 'unknown') === origin) : turns;
    const range = (start: number, end = now) => {
      const summary = summarizeRange(events, outcomes, start, end);
      const within = (at: number) => at >= start && at < end;
      if (missing.some(within)) summary.missingUsage = true;
      if (data.pendingUsageAt?.some(within)) summary.pendingUsage = true;
      return summary;
    };
    const lastWeek = range(week);
    const latestIsToday = latest === -Infinity || latest >= midnight(now);
    const ranges: LocalRanges = {
      today: range(midnight(now)), week: lastWeek, month: range(month), '24h': range(now - day),
      latest: latestIsToday ? lastWeek : range(midnight(latest, -6), midnight(latest, 1)),
    };
    if (resetMs !== undefined && isUsageCount(resetMs) && now < resetMs && resetMs <= now + 7 * day) {
      ranges.cycle = range(resetMs - 7 * day);
    }
    return ranges;
  }
  return { state: 'ready', checkedAt: now, partial, priceDate, ranges: rangesFor(),
    ...(split ? { byOrigin: { desktop: rangesFor('desktop'), cli: rangesFor('cli'), unknown: rangesFor('unknown') } } : {}),
    unscoped: data.unscoped, projectionLag: data.projectionLag, noFiles: data.noFiles };
}
