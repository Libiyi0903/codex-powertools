import { isUsageCount } from '../../contracts/usage-count.ts';

export type Delivery = { tokens: number; durationMs: number };
export const chartWindow = 14;
const recentWindow = 5;

function isDelivery(sample: Delivery) {
  return isUsageCount(sample.tokens) && sample.tokens > 0 &&
    isUsageCount(sample.durationMs) && sample.durationMs > 0;
}

export function deliveryRate(tokens: number, ms: number) {
  return ms > 0 ? tokens * 1000 / ms : null;
}

// One time-ordered series per thread and model. Only observations, never
// request totals or the intervals between messages, contribute to speed.
export function deliverySummary(samples: readonly Delivery[]) {
  const rolling: (number | null)[] = [];
  const window: { rate: number; ms: number }[] = [];
  let tokens = 0, ms = 0, recentTokens = 0, recentMs = 0;
  let peak: number | null = null;
  const valid = samples.filter(isDelivery);
  for (const sample of valid) {
    tokens += sample.tokens;
    ms += sample.durationMs;
    if (rolling.length >= valid.length - chartWindow) {
      recentTokens += sample.tokens;
      recentMs += sample.durationMs;
    }
    window.push({ rate: sample.tokens * 1000 / sample.durationMs, ms: sample.durationMs });
    if (window.length > recentWindow) window.shift();
    // Show a single estimate immediately. Once more data arrives it still
    // contributes to the median, but cannot set a peak on its own.
    if (window.length === 1 && valid.length > 1) {
      rolling.push(null);
      continue;
    }
    const half = window.reduce((sum, p) => sum + p.ms, 0) / 2;
    let elapsed = 0;
    const median = window.toSorted((a, b) => a.rate - b.rate).find(p => {
      elapsed += p.ms;
      return elapsed >= half;
    })!.rate;
    rolling.push(median);
    peak = Math.max(peak ?? 0, median);
  }
  return { tokens, ms, count: valid.length, rolling, peak, speed: rolling.at(-1) ?? null,
    mean: deliveryRate(tokens, ms), recentMean: deliveryRate(recentTokens, recentMs) };
}
