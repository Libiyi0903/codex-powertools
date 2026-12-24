export type Source = 'environment' | 'cli' | 'desktop' | 'local' | 'workspace' | 'git' | 'radar';
export type Result = {
  source: Source;
  state: 'ready' | 'partial' | 'invalid' | 'unavailable' | 'failed';
  observedAt: number;
  data: object | null;
  reason: string | null;
  lines: string[];
};

const codes = { ready: 0, invalid: 2, unavailable: 3, failed: 4, partial: 5 } as const;

// Never forward raw process errors, paths, transport replies, personal identifiers
// or terminal control sequences into output. Subcommands project allowed fields.
export const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
export const count = (n: number | null) => n === null ? '—' : n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
export const time = (ms: number | null) => ms === null ? '—' : new Date(ms).toLocaleString('zh-CN', { hour12: false });
export const originNames = { all: '本机合并', desktop: '仅桌面', cli: '仅 CLI', unknown: '来源未知' };

export function ready(source: Source, data: object, lines: string[], partial?: string, observedAt = Date.now()): Result {
  return { source, observedAt, data, reason: partial ?? null, lines, state: partial ? 'partial' : 'ready' };
}

export function problem(source: Source, reason: string, state: 'invalid' | 'unavailable' | 'failed' = 'unavailable'): Result {
  return { source, reason, state, data: null, observedAt: Date.now(), lines: [] };
}

export function printResult(result: Result, json: boolean) {
  const { lines, ...view } = result;
  if (json) process.stdout.write(JSON.stringify({ schemaVersion: 1, ...view }) + '\n');
  else {
    if (lines.length) process.stdout.write(lines.map(plain).join('\n') + '\n');
    if (result.reason) process.stderr.write(plain(result.reason) + '\n');
  }
  return codes[result.state];
}
