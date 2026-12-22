type NumberOrNull = number | null;
export type Usage = { input: NumberOrNull; cached: NumberOrNull; output: NumberOrNull; total: NumberOrNull };
export type Portions = Record<'messages' | 'prompt' | 'tools' | 'agents' | 'skills' | 'plugins' | 'mcp' | 'rules', number>;

export type Trend = {
  speed: NumberOrNull;
  output: number;
  durationMs: number;
  cache: NumberOrNull;
  turnFirstTokenMs: NumberOrNull;
};
export type Metrics = {
  model: string | null;
  modelSource: 'usage' | 'context' | null;
  turns: number;
  steps: NumberOrNull;
  responses: NumberOrNull;
  toolCalls: NumberOrNull;
  commandMs: NumberOrNull;
  replyMs: NumberOrNull;
  compactions: number;
  window: NumberOrNull;
  used: NumberOrNull;
  breakdown: (Portions & { unknown: number }) | null;
  last: Usage | null;
  total: Usage | null;
  firstTokenMs: NumberOrNull;
  meanFirstTokenMs: NumberOrNull;
  firstTokenSamples: number;
  firstTextMs: NumberOrNull;
  speed: NumberOrNull;
  mean: NumberOrNull;
  recentMean: NumberOrNull;
  peak: NumberOrNull;
  trend: Trend[];
  partial: boolean;
};
export type MetricsView = Metrics | 'loading' | 'unavailable';
