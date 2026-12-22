import { usageCount } from '../../contracts/usage-count.ts';
import { portions } from './metrics-view.ts';
import type { Metrics, Portions, Trend, Usage } from '../../contracts/metrics.ts';
// All input is untrusted JSONL. Keep only counters and the few identifiers
// needed to pair events. Never retain messages, tool results or raw records.
type Row = Record<string, unknown>;
type NumberOrNull = number | null;
const emptyPortions = {
  messages: 0, prompt: 0, tools: 0, agents: 0, skills: 0, plugins: 0, mcp: 0, rules: 0,
};
type UsageRecord = { usage: Usage; weights: Portions; identified: boolean };

function object(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}
function identifier(value: unknown) {
  return typeof value === 'string' && value.length <= 160 && value.trim() ? value : null;
}
function usage(raw: unknown): Usage | null {
  const value = object(raw);
  if (!value) return null;
  const input = usageCount(value.input_tokens);
  const cached = usageCount(value.cached_input_tokens);
  const output = usageCount(value.output_tokens);
  const total = usageCount(value.total_tokens);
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

// The host lists roots once, then supplies one file path per skill. Resolve
// aliases inside this envelope only. Never open a skill or retain its path.
function addSkills(weights: Portions, text: string) {
  const roots = new Set<string>();
  const pluginPath = /\/plugins\/cache\//i;
  for (const line of text.split(/(?<=\n)/)) {
    const root = /^- `(r\d+)` = `([^`]+)`/.exec(line);
    if (root && pluginPath.test(root[2]!.replaceAll('\\', '/'))) roots.add(root[1]!);
    const start = line.lastIndexOf('(file: ');
    const path = line.startsWith('- ') && start >= 0 && /SKILL\.md\)\s*$/i.test(line) &&
      line.slice(start + 7).replaceAll('\\', '/');
    const plugin = path && (roots.has(path.split('/', 1)[0]!) || pluginPath.test(path));
    weights[plugin ? 'plugins' : 'skills'] += Buffer.byteLength(line);
  }
}

function addMessage(weights: Portions, role: unknown, text: string) {
  // Whole protocol envelopes only. Mentions in prose, code, call arguments
  // and results must not create new skill, agent or tool categories.
  const envelope = (name: string) => text.startsWith('<' + name + '>') && text.trimEnd().endsWith('</' + name + '>');
  if (role === 'developer') {
    if (envelope('skills_instructions')) return addSkills(weights, text);
    if (envelope('tools')) {
      for (const line of text.split(/(?<=\n)/)) {
        weights[line.startsWith('- mcp__') ? 'mcp' : 'tools'] += Buffer.byteLength(line);
      }
    } else if (envelope('multi_agent_role') || envelope('multi_agent_mode')) weights.agents += Buffer.byteLength(text);
    else weights.prompt += Buffer.byteLength(text);
  } else if (role === 'system') weights.prompt += Buffer.byteLength(text);
  else if (role === 'assistant') weights.messages += Buffer.byteLength(text);
  else if (role === 'user') {
    const bytes = Buffer.byteLength(text);
    if (envelope('skill')) weights.skills += bytes;
    else if (envelope('environment_context')) weights.prompt += bytes;
    else if (text.startsWith('# AGENTS.md instructions') && text.includes('<INSTRUCTIONS>') &&
        text.trimEnd().endsWith('</INSTRUCTIONS>')) weights.rules += bytes;
    else weights.messages += bytes;
  }
}

function addItem(weights: Portions, item: Row) {
  switch (item.type) {
    case 'message':
      forText(item.content, text => addMessage(weights, item.role, text));
      break;
    case 'agent_message':
      weights.agents += textSize(item.content);
      break;
    case 'additional_tools':
      if (!Array.isArray(item.tools)) break;
      for (const raw of item.tools) {
        const tool = object(raw);
        if (!tool || typeof tool.name !== 'string') continue;
        // A namespace owns its nested definitions. Count the full tree once.
        const bytes = Buffer.byteLength(JSON.stringify(tool));
        if (tool.name.startsWith('mcp__')) weights.mcp += bytes;
        else if (tool.name === 'collaboration') weights.agents += bytes;
        else weights.tools += bytes;
      }
      break;
    case 'function_call': case 'custom_tool_call':
      weights.messages += textSize(item.arguments ?? item.input);
      break;
    case 'function_call_output': case 'custom_tool_call_output':
      weights.messages += textSize(item.output);
      break;
  }
}
const historyLimit = 32768;
const recentWindow = 5;
const chartWindow = 14;
type Timing = Omit<Trend, 'speed' | 'turnFirstTokenMs'> & { turn: string | null; model: string | null; rate: number };

// Only multi-sample windows contribute to the rolling peak and curve.
function weightedMedian(samples: Timing[]) {
  if (samples.length < 2) return null;
  let remaining = samples.reduce((sum, p) => sum + p.durationMs, 0) / 2;
  for (const p of samples.toSorted((a, b) => a.rate - b.rate)) {
    remaining -= p.durationMs;
    if (remaining <= 0) return p.rate; // lower median on an exact tie
  }
  return null;
}

function speedSummary(samples: Timing[]) {
  // Until a second observation arrives, show the single delivery interval
  // explicitly as provisional. Never carry its standalone peak forward.
  if (samples.length === 1) {
    const sample = samples[0]!;
    const speed = sample.rate;
    return { mean: speed, peak: speed, speed, recentMean: speed, points: [{ sample, speed }] };
  }
  let peak: NumberOrNull = null;
  const points = [];
  for (let i = 0; i < samples.length; i++) {
    const speed = weightedMedian(samples.slice(Math.max(0, i + 1 - recentWindow), i + 1));
    if (speed !== null) peak = Math.max(peak ?? 0, speed);
    if (i >= samples.length - chartWindow) points.push({ sample: samples[i]!, speed });
  }
  return {
    mean: weightedMedian(samples), peak, speed: points.at(-1)?.speed ?? null,
    recentMean: weightedMedian(samples.slice(-chartWindow)), points,
  };
}

export class MetricAccumulator {
  readonly #thread: string;
  readonly #seen = new Set<string>();
  #base = 0;
  #weights = { ...emptyPortions };
  #beforeOutput: Portions | null = null;
  #sampled = { ...this.#weights };
  #last: Usage | null = null;
  #total: Usage | null = null;
  #window: NumberOrNull = null;
  #model: string | null = null;
  #modelSource: Metrics['modelSource'] = null;
  #turns = 0;
  #steps = 0;
  #responses = 0;
  #toolCalls: NumberOrNull = 0;
  #commandRanges: [number, number][] = [];
  #commandMs = 0;
  #turnId: string | null = null;
  #userMs: NumberOrNull = null;
  #turnFirstMs: NumberOrNull = null;
  #firstTextMs: NumberOrNull = null;
  #firstTokenMs: NumberOrNull = null;
  #firstTokenSum = 0;
  #firstTokenSamples = 0;
  readonly #firstTokenByTurn = new Map<string, number>();
  #hasText = false;
  #historyCount = 0;
  #completedCount = 0;
  #nativeUsage = false;
  #record: UsageRecord | null = null;
  #usageKey = '';
  #duration = 0;
  #timings: Timing[] = [];
  #summary: ReturnType<typeof speedSummary> | undefined;
  #pending = 0;
  #partial = false;

  constructor(thread: string) { this.#thread = thread; }

  matchesTurn(id: string) { return this.#turnId === id; }

  // A revision continues the retained observations and deduplication sets.
  // Only its own requests can supply the current window and cumulative counters.
  beginRevision() {
    // Never pair a missing completion (or history) with a later version.
    this.#historyCount = this.#completedCount = Math.max(this.#historyCount, this.#completedCount);
    this.#turnId = null;
    this.#userMs = this.#turnFirstMs = null;
    this.#hasText = this.#nativeUsage = false;
    this.#pending = 0;
    this.#record = this.#beforeOutput = null;
    this.#usageKey = '';
    this.#last = this.#total = null;
    this.#window = null;
  }

  skipped() {
    this.#partial = true;
    this.#pending = 0;
    this.#record = null;
  }

  #remember(id: string) {
    if (this.#seen.has(id)) return false;
    // Bound retention even for a malformed log with arbitrarily many IDs.
    if (this.#seen.size >= historyLimit) {
      this.#partial = true;
      this.#seen.delete(this.#seen.values().next().value!);
    }
    this.#seen.add(id);
    return true;
  }

  #readModel(value: unknown, source: 'usage' | 'context') {
    if (typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,63}$/i.test(value)) {
      if (value !== this.#model) {
        // A usage record can identify the model only after its text arrived.
        if (source === 'usage') {
          for (let i = this.#timings.length - this.#pending; i < this.#timings.length; i++) {
            this.#timings[i]!.model = value;
          }
        } else this.#pending = 0;
        this.#summary = undefined;
      }
      this.#model = value;
      this.#modelSource = source;
    }
  }

  // Completion order can differ from start order. Maintain the union of
  // measured command intervals, including late intervals bridging two runs.
  #onCommand(p: Row) {
    let start = usageCount(p.started_at_ms), end = usageCount(p.completed_at_ms);
    if (start === null || end === null || end < start) return;
    const ranges = this.#commandRanges;
    let first = ranges.length;
    while (first && ranges[first - 1]![1] >= start) first--;
    let next = first;
    while (next < ranges.length && ranges[next]![0] <= end) {
      const [a, b] = ranges[next++]!;
      this.#commandMs -= b - a;
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
    if (first === next && ranges.length >= historyLimit) { this.#partial = true; return; }
    ranges.splice(first, next - first, [start, end]);
    this.#commandMs += end - start;
  }

  #takeInput() {
    const input = this.#beforeOutput ?? { ...this.#weights };
    this.#beforeOutput = null;
    return input;
  }

  #sample(next: Usage, total: Usage | null, record: UsageRecord | null) {
    this.#total = total ?? this.#total;
    // A token_count after a tool often mirrors the usage record from BEFORE
    // that tool's output. Freeze the proportions at the first copy.
    const key = JSON.stringify([next, this.#total]);
    if (!record?.identified && key === this.#usageKey) return false;
    this.#usageKey = key;
    this.#last = next;
    this.#sampled = record?.weights ?? this.#takeInput();
    return true;
  }

  #pairCache(next: Usage, turn: string | null) {
    for (const point of this.#timings.slice(this.#timings.length - this.#pending)) {
      if (!turn || point.turn === turn) point.cache = cachePercent(next);
    }
    this.#pending = 0;
  }

  #compact(history?: unknown) {
    this.#last = null;
    this.#record = null;
    this.#usageKey = '';
    this.#pending = 0;
    this.#beforeOutput = null;
    this.#weights = { ...emptyPortions, prompt: this.#base };
    if (Array.isArray(history)) {
      for (const raw of history) {
        const item = object(raw);
        if (item) addItem(this.#weights, item);
      }
    }
  }

  #onMessage(p: Row) {
    const start = usageCount(p.started_at_ms), end = usageCount(p.completed_at_ms);
    const count = usageCount(p.content_token_count);
    if (!this.#hasText) {
      this.#hasText = true;
      if (this.#userMs !== null && start !== null && start >= this.#userMs) this.#turnFirstMs = start - this.#userMs;
    }
    if (count && start !== null && end !== null && end > start) {
      const duration = end - start;
      this.#duration += duration;
      if (this.#timings.length === historyLimit) {
        this.#partial = true;
        this.#timings.shift();
      }
      this.#timings.push({ model: this.#model, rate: count * 1000 / duration,
        cache: null, output: count, durationMs: duration,
        turn: identifier(p.turn_id) ?? this.#turnId });
      this.#summary = undefined;
      this.#pending = Math.min(this.#pending + 1, this.#timings.length);
    }
  }

  add(row: unknown) {
    const r = object(row), p = object(r?.payload);
    if (!r || !p || (p.thread_id !== undefined && p.thread_id !== this.#thread)) return;
    const turn = identifier(p.turn_id);
    const otherTurn = turn && this.#turnId && turn !== this.#turnId;
    if (r.type === 'session_meta') {
      // A new file replaces just the base instructions. Preserve retained
      // system/developer messages without counting the header twice.
      const base = textSize(object(p.base_instructions)?.text ?? p.base_instructions);
      this.#weights.prompt += base - this.#base;
      this.#base = base;
    } else if (r.type === 'response_item') {
      // The log appends generated output before reporting that request's
      // usage. The reply, calls and later results enter the *next* prompt.
      const call = p.type === 'function_call' || p.type === 'custom_tool_call';
      if (call) {
        const id = identifier(p.call_id);
        if (id && !this.#remember('call:' + id)) return;
        if (!id) this.#toolCalls = null;
        else if (this.#toolCalls !== null) this.#toolCalls++;
      }
      if ((p.type === 'message' && p.role === 'assistant') || call) {
        this.#beforeOutput ??= { ...this.#weights };
      }
      addItem(this.#weights, p);
    } else if (r.type === 'turn_context' && !otherTurn) {
      this.#readModel(p.model, 'context');
    } else if (r.type === 'compacted') {
      const id = identifier(p.window_id) ?? identifier(p.compaction_response_id);
      if (id && !this.#remember('window:' + id)) return;
      if (++this.#historyCount >= this.#completedCount) this.#compact(p.replacement_history);
    } else if (r.type === 'token_usage_record') {
      const id = identifier(p.response_id);
      if (id && !this.#remember('response:' + id)) return;
      if (id) this.#responses++;
      if (otherTurn) return;
      this.#readModel(p.model, 'usage');
      const latest = usage(p.usage);
      if (!latest) { this.#pending = 0; this.#record = null; return; }
      this.#record = { usage: latest, weights: this.#takeInput(), identified: !!id };
      // The raw thread total includes the compaction request in this build.
      // The desktop token_count does not. Don't alternate between totals.
      if (!this.#nativeUsage) this.#sample(latest, usage(p.thread_token_usage), this.#record);
      // The graph can use this batch even if its desktop mirror is delayed.
      this.#pairCache(latest, turn);
    } else if (r.type === 'event_msg') {
      if (p.type === 'task_started') {
        this.#turnId = turn;
        this.#beforeOutput = null;
        this.#record = null;
        this.#window = usageCount(p.model_context_window) || this.#window;
        this.#hasText = false;
        this.#userMs = null;
        this.#turnFirstMs = null;
        this.#pending = 0;
      } else if (p.type === 'token_count') {
        if (otherTurn) return;
        const info = object(p.info);
        if (!info) return; // a limits-only event carries no usage
        this.#window = usageCount(info.model_context_window) || this.#window;
        const latest = usage(info.last_token_usage);
        const total = usage(info.total_token_usage);
        if (latest) {
          const match = this.#record && JSON.stringify(this.#record.usage) === JSON.stringify(latest);
          this.#nativeUsage = true;
          const fresh = this.#sample(latest, total, match ? this.#record : null);
          if (!match && fresh) this.#pairCache(latest, turn);
          this.#record = null;
        } else if (total) this.#total = total;
      } else if (p.type === 'task_complete') {
        if (turn && !this.#remember('done:' + turn)) return;
        this.#turns++;
        this.#firstTokenMs = usageCount(p.time_to_first_token_ms);
        if (this.#firstTokenMs !== null) {
          this.#firstTokenSum += this.#firstTokenMs;
          this.#firstTokenSamples++;
          // Resolve latency for the visible points only. Avoid rescanning the
          // entire session on every turn completion during history replay.
          if (turn) {
            if (this.#firstTokenByTurn.size >= historyLimit) {
              this.#firstTokenByTurn.delete(this.#firstTokenByTurn.keys().next().value!);
            }
            this.#firstTokenByTurn.set(turn, this.#firstTokenMs);
          }
        }
        this.#firstTextMs = null;
        if (otherTurn) return;
        this.#firstTextMs = this.#turnFirstMs;
        this.#turnFirstMs = this.#userMs = null;
        this.#hasText = false;
        this.#pending = 0;
      } else if (p.type === 'turn_aborted') {
        if (otherTurn) return;
        this.#pending = 0;
      } else if (p.type === 'item_completed') {
        const item = object(p.item);
        if (!item || otherTurn) return;
        const id = identifier(item.id), kind = identifier(item.type);
        if (id && kind) {
          if (!this.#remember('item:' + kind + ':' + id)) return;
          this.#steps++;
        }
        if (item.type === 'UserMessage' && this.#userMs === null && !this.#hasText) {
          this.#userMs = usageCount(p.completed_at_ms) ?? usageCount(p.started_at_ms);
        } else if (item.type === 'AgentMessage') {
          this.#onMessage(p);
        } else if (item.type === 'CommandExecution') {
          this.#onCommand(p);
        } else if (item.type === 'ContextCompaction') {
          // Newer logs write both a replacement history and a completion,
          // sometimes with the first fresh token_count in between.
          if (++this.#completedCount > this.#historyCount) this.#compact();
        }
      }
    }
  }

  snapshot(): Metrics {
    // The desktop context ring uses last.totalTokens, including the response.
    // Only the prompt is classified. Cached tokens are already part of input.
    const used = this.#window && this.#last?.total != null ? Math.min(this.#window, this.#last.total) : null;
    const prompt = used !== null && this.#last?.input != null ? Math.min(used, this.#last.input) : null;
    const summary = this.#summary ??= speedSummary(this.#timings.filter(p => p.model === this.#model));
    return {
      model: this.#model, modelSource: this.#modelSource, turns: this.#turns,
      steps: this.#steps || null, responses: this.#responses || null, toolCalls: this.#toolCalls,
      commandMs: this.#commandRanges.length ? this.#commandMs : null, replyMs: this.#duration || null,
      compactions: Math.max(this.#historyCount, this.#completedCount),
      window: this.#window, used, breakdown: portions(this.#sampled, prompt),
      last: this.#last, total: this.#total,
      firstTokenMs: this.#firstTokenMs, firstTextMs: this.#firstTextMs,
      firstTokenSamples: this.#firstTokenSamples,
      meanFirstTokenMs: this.#firstTokenSamples ? Math.round(this.#firstTokenSum / this.#firstTokenSamples) : null,
      speed: summary.speed, mean: summary.mean, recentMean: summary.recentMean, peak: summary.peak,
      trend: summary.points.map(({ sample, speed }) => ({
        speed, cache: sample.cache, durationMs: sample.durationMs, output: sample.output,
        turnFirstTokenMs: sample.turn ? this.#firstTokenByTurn.get(sample.turn) ?? null : null,
      })),
      partial: this.#partial,
    };
  }
}
