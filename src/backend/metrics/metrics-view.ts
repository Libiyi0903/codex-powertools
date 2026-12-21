import type { Metrics, Portions } from '../../contracts/metrics.ts';

export function portions(bytes: Portions, used: number | null): Metrics['breakdown'] {
  if (!used) return null;
  const sum = Object.values(bytes).reduce((total, n) => total + n, 0);
  // Roughly four UTF-8 bytes per token. Don't allocate unexplained tokens
  // across known categories or exceed the measured context, even by rounding.
  const scale = sum ? Math.min(0.25, used / sum) : 0;
  const tokens = { ...bytes, unknown: used };
  for (const key of Object.keys(bytes) as (keyof Portions)[]) {
    tokens[key] = Math.floor(bytes[key] * scale);
    tokens.unknown -= tokens[key];
  }
  return tokens;
}
