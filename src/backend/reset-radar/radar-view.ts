import type { RadarView, ResetEvent } from '../../contracts/reset-radar.ts';

export function resetStatistics(rows: ResetEvent[]): RadarView['stats'] {
  const dates = rows.map(item => item.at).sort((a, b) => a - b);
  const count = dates.length;
  if (count < 2) return { count, averageMs: null, longestMs: null };
  let longestMs = 0;
  for (let i = 1; i < count; i++) longestMs = Math.max(longestMs, dates[i]! - dates[i - 1]!);
  return { count, averageMs: (dates[count - 1]! - dates[0]!) / (count - 1), longestMs };
}
