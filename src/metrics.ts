// All input is untrusted JSONL. Keep only counters and the few identifiers
// needed to pair events. Never retain messages, tool results or raw records.
type Row = Record<string, unknown>;
type NumberOrNull = number | null;
type Usage = { input: NumberOrNull; cached: NumberOrNull; output: NumberOrNull; total: NumberOrNull };
type Portions = { dialogue: number; instructions: number; skills: number; calls: number; results: number };
export type Trend = { speed: NumberOrNull; cache: NumberOrNull };
export type Metrics = {
  model: string | null;
  turns: number;
  compactions: number;
  window: NumberOrNull;
  used: NumberOrNull;
  breakdown: (Portions & { unknown: number }) | null;
  last: Usage | null;
  total: Usage | null;
  firstTokenMs: NumberOrNull;
  firstTextMs: NumberOrNull;
  speed: NumberOrNull;
  mean: NumberOrNull;
  peak: NumberOrNull;
  trend: Trend[];
  partial: boolean;
};
export type MetricsView = Metrics | 'loading' | 'unavailable';

function object(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}
function natural(value: unknown): NumberOrNull {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function identifier(value: unknown) {
  return typeof value === 'string' && value.length <= 160 && value.length ? value : null;
}
function usage(raw: unknown): Usage | null {
  const value = object(raw);
  if (!value) return null;
  const input = natural(value.input_tokens);
  const cached = natural(value.cached_input_tokens);
  const output = natural(value.output_tokens);
  const total = natural(value.total_tokens);
  if (input === null && output === null && total === null) return null;
  return { input, cached: input !== null && cached !== null && cached <= input ? cached : null, output, total };
}
function cachePercent(stats: Usage | null) {
  return stats?.input && stats.cached !== null ? stats.cached / stats.input * 100 : null;
}
function forText(value: unknown, consume: (text: string) => void) {
  if (typeof value === 'string') { consume(value); return; }
  if (!Array.isArray(value)) return;
  for (const part of value) {
    const item = object(part);
    if (item && typeof item.type === 'string' &&
        ['input_text', 'output_text', 'text'].includes(item.type) && typeof item.text === 'string') {
      consume(item.text);
    }
  }
}
function textSize(value: unknown): number {
  let bytes = 0;
  forText(value, text => { bytes += Buffer.byteLength(text, 'utf8'); });
  return bytes;
}
function addItem(weights: Portions, item: Row) {
  switch (item.type) {
    case 'message':
      forText(item.content, text => {
        const bytes = Buffer.byteLength(text);
        // Classify whole protocol envelopes only. An ordinary mention of a
        // skill, an argument or an example in assistant prose is not a skill.
        if ((item.role === 'developer' && text.startsWith('<skills_instructions>') && text.endsWith('</skills_instructions>')) ||
            (item.role === 'user' && text.startsWith('<skill>') && text.endsWith('</skill>'))) {
          weights.skills += bytes;
        } else if (item.role === 'developer' || item.role === 'system' ||
            (item.role === 'user' && ((text.startsWith('<environment_context>') && text.endsWith('</environment_context>')) ||
              (text.startsWith('# AGENTS.md instructions') && text.endsWith('</INSTRUCTIONS>'))))) {
          weights.instructions += bytes;
        } else if (item.role === 'user' || item.role === 'assistant') weights.dialogue += bytes;
      });
      break;
    case 'additional_tools':
      if (Array.isArray(item.tools)) weights.instructions += Buffer.byteLength(JSON.stringify(item.tools));
      break;
    case 'function_call': case 'custom_tool_call':
      weights.calls += textSize(item.arguments ?? item.input);
      break;
    case 'function_call_output': case 'custom_tool_call_output':
      weights.results += textSize(item.output);
      break;
  }
}
function portions(bytes: Portions, used: NumberOrNull): Metrics['breakdown'] {
  const sum = bytes.dialogue + bytes.instructions + bytes.skills + bytes.calls + bytes.results;
  if (!sum || !used) return null;
  // Roughly four UTF-8 bytes per token. Don't allocate unexplained tokens
  // across known categories or exceed the measured context, even by rounding.
  const scale = Math.min(0.25, used / sum);
  const dialogue = Math.floor(bytes.dialogue * scale), instructions = Math.floor(bytes.instructions * scale);
  const skills = Math.floor(bytes.skills * scale);
  const calls = Math.floor(bytes.calls * scale), results = Math.floor(bytes.results * scale);
  return { dialogue, instructions, skills, calls, results, unknown: used - dialogue - instructions - skills - calls - results };
}
function remember(ids: Set<string>, id: string | null) {
  if (!id) return true;
  if (ids.has(id)) return false;
  ids.add(id);
  if (ids.size > 256) ids.delete(ids.values().next().value!);
  return true;
}

export class MetricAccumulator {
  readonly #thread: string;
  readonly #seen = new Set<string>();
  #base = 0;
  #weights: Portions = { dialogue: 0, instructions: 0, skills: 0, calls: 0, results: 0 };
  #sampled = { ...this.#weights };
  #last: Usage | null = null;
  #total: Usage | null = null;
  #window: NumberOrNull = null;
  #model: string | null = null;
  #turns = 0;
  #turnId: string | null = null;
  #userMs: NumberOrNull = null;
  #turnFirstMs: NumberOrNull = null;
  #firstTextMs: NumberOrNull = null;
  #firstTokenMs: NumberOrNull = null;
  #hasText = false;
  #historyCount = 0;
  #completedCount = 0;
  #nativeUsage = false;
  #record: { usage: Usage; weights: Portions } | null = null;
  #usageKey = '';
  #tokens = 0;
  #duration = 0;
  #peak: NumberOrNull = null;
  #speed: NumberOrNull = null;
  #trend: Trend[] = [];
  #pending = 0;
  #partial = false;

  constructor(thread: string) { this.#thread = thread; }

  skipped() { this.#partial = true; }

  #readModel(value: unknown) {
    if (typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,63}$/i.test(value)) this.#model = value;
  }

  #sample(next: Usage, total: Usage | null, weights: Portions) {
    this.#total = total ?? this.#total;
    // A token_count after a tool often mirrors the usage record from BEFORE
    // that tool's output. Freeze the proportions at the first copy.
    const key = JSON.stringify([next, this.#total]);
    if (key === this.#usageKey && !this.#pending) return;
    this.#usageKey = key;
    this.#last = next;
    this.#sampled = { ...weights };
    for (const point of this.#trend.slice(this.#trend.length - this.#pending)) point.cache = cachePercent(next);
    this.#pending = 0;
  }

  #compact(history?: unknown) {
    this.#last = null;
    this.#record = null;
    this.#usageKey = '';
    this.#pending = 0;
    this.#weights = { dialogue: 0, instructions: this.#base, skills: 0, calls: 0, results: 0 };
    if (Array.isArray(history)) {
      for (const raw of history) {
        const item = object(raw);
        if (item) addItem(this.#weights, item);
      }
    }
  }

  #onMessage(p: Row) {
    const start = natural(p.started_at_ms), end = natural(p.completed_at_ms);
    const count = natural(p.content_token_count);
    if (!this.#hasText) {
      this.#hasText = true;
      if (this.#userMs !== null && start !== null && start >= this.#userMs) this.#turnFirstMs = start - this.#userMs;
    }
    let speed: NumberOrNull = null;
    if (count && start !== null && end !== null && end > start) {
      const duration = end - start;
      speed = count * 1000 / duration;
      this.#tokens += count;
      this.#duration += duration;
      this.#peak = Math.max(this.#peak ?? 0, speed);
      this.#speed = speed;
    }
    this.#trend.push({ speed, cache: null });
    if (this.#trend.length > 16) this.#trend.shift();
    this.#pending = Math.min(this.#pending + 1, this.#trend.length);
  }

  add(row: unknown) {
    const r = object(row), p = object(r?.payload);
    if (!r || !p || (p.thread_id !== undefined && p.thread_id !== this.#thread)) return;
    if (r.type === 'session_meta') {
      this.#base = textSize(object(p.base_instructions)?.text ?? p.base_instructions);
      this.#weights.instructions = this.#base;
    } else if (r.type === 'response_item') {
      addItem(this.#weights, p);
    } else if (r.type === 'turn_context') {
      this.#readModel(p.model);
    } else if (r.type === 'compacted') {
      const id = identifier(p.window_id) ?? identifier(p.compaction_response_id);
      if (id && !remember(this.#seen, 'window:' + id)) return;
      if (++this.#historyCount >= this.#completedCount) this.#compact(p.replacement_history);
    } else if (r.type === 'token_usage_record') {
      const id = identifier(p.response_id);
      if (id && !remember(this.#seen, 'response:' + id)) return;
      this.#readModel(p.model);
      const latest = usage(p.usage);
      if (!latest) return;
      this.#record = { usage: latest, weights: { ...this.#weights } };
      // The raw thread total includes the compaction request in this build.
      // The desktop token_count does not. Don't alternate between totals.
      if (!this.#nativeUsage) this.#sample(latest, usage(p.thread_token_usage), this.#weights);
    } else if (r.type === 'event_msg') {
      const turn = identifier(p.turn_id);
      if (p.type === 'task_started') {
        this.#turnId = turn;
        this.#window = natural(p.model_context_window) || this.#window;
        this.#hasText = false;
        this.#userMs = null;
        this.#turnFirstMs = null;
        this.#pending = 0;
      } else if (p.type === 'token_count') {
        const info = object(p.info);
        if (!info) return; // a limits-only event carries no usage
        this.#window = natural(info.model_context_window) || this.#window;
        const latest = usage(info.last_token_usage);
        const total = usage(info.total_token_usage);
        if (latest) {
          const match = this.#record && JSON.stringify(this.#record.usage) === JSON.stringify(latest);
          this.#nativeUsage = true;
          this.#sample(latest, total, match ? this.#record!.weights : this.#weights);
          this.#record = null;
        } else if (total) this.#total = total;
      } else if (p.type === 'task_complete') {
        if (turn && !remember(this.#seen, 'done:' + turn)) return;
        this.#turns++;
        this.#firstTokenMs = natural(p.time_to_first_token_ms);
        this.#firstTextMs = !turn || !this.#turnId || turn === this.#turnId ? this.#turnFirstMs : null;
        this.#turnFirstMs = this.#userMs = null;
        this.#hasText = false;
        this.#pending = 0;
      } else if (p.type === 'turn_aborted') {
        this.#pending = 0;
      } else if (p.type === 'item_completed') {
        const item = object(p.item);
        if (!item || (turn && this.#turnId && turn !== this.#turnId)) return;
        const id = identifier(item.id);
        if (item.type === 'UserMessage' && this.#userMs === null && !this.#hasText) {
          this.#userMs = natural(p.completed_at_ms) ?? natural(p.started_at_ms);
        } else if (item.type === 'AgentMessage') {
          if (id && !remember(this.#seen, 'message:' + id)) return;
          this.#onMessage(p);
        } else if (item.type === 'ContextCompaction') {
          if (id && !remember(this.#seen, 'compacted:' + id)) return;
          // Newer logs write both a replacement history and a completion,
          // sometimes with the first fresh token_count in between.
          if (++this.#completedCount > this.#historyCount) this.#compact();
        }
      }
    }
  }

  snapshot(): Metrics {
    const used = this.#window && this.#last?.total != null ? Math.min(this.#window, this.#last.total) : null;
    return {
      model: this.#model, turns: this.#turns, compactions: Math.max(this.#historyCount, this.#completedCount),
      window: this.#window, used, breakdown: portions(this.#sampled, used),
      last: this.#last, total: this.#total,
      firstTokenMs: this.#firstTokenMs, firstTextMs: this.#firstTextMs,
      speed: this.#speed, mean: this.#duration ? this.#tokens * 1000 / this.#duration : null,
      peak: this.#peak, trend: this.#trend.map(point => ({ ...point })), partial: this.#partial,
    };
  }
}
