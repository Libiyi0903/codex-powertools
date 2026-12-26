// Read-only diagnostic. Supply one known thread, never pick the newest file or infer an account.
import { open } from 'node:fs/promises';
import { relative } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { followsHistory, historyChunks } from '../../src/adapters/local-session/rollout-history.ts';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';

const tokenKeys = [
  'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens',
];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const identifier = value => typeof value === 'string' && value.length <= 160 && value.trim() ? value : null;
const rounded = n => Math.round(n * 100) / 100;

function usage(raw) {
  if (!raw) return null;
  const stats = Object.fromEntries(tokenKeys.map(k => [k, count(raw[k])]));
  const { input_tokens: input, cached_input_tokens: cached } = stats;
  if (input === null && stats.output_tokens === null && stats.total_tokens === null) return null;
  stats.cachedPercent = input > 0 && cached !== null && cached <= input
    ? rounded(100 * cached / input) : null;
  return stats;
}

// Only return allowlisted counters. The transcript, tool outputs, account info
// and rate_limits fields must never be copied into the result or error messages.
export async function summarize(lines, threadId, workspace = process.cwd()) {
  if (!threadId) throw new Error('THREAD_REQUIRED');
  let verified = false;
  let last = null, total = null, windowTokens = null;
  let latestTtftMs = null, model = null, turn = null, batch = 0;
  const timings = [], seen = new Set(), responses = new Set(), completed = new Set();
  let cwdMatches = null, malformedLines = 0, finishedTurns = 0;
  let compactedRows = 0, priorCompactions = 0, revisionItems = 0, revisionRows = 0;
  const compactedWindows = new Set(), completedItems = new Set();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      if (!verified) throw new Error('INVALID_HEADER');
      batch = timings.length;
      malformedLines++;
      continue;
    }
    const p = row?.payload;
    if (!verified || row?.type === 'session_meta') {
      if (row?.type !== 'session_meta' || p?.id !== threadId) throw new Error('WRONG_THREAD');
      if (verified && p.history_base != null) {
        // Retain timing samples and completed turns across revisions, but
        // only this version's native snapshot can describe its current usage.
        last = total = windowTokens = turn = null;
        batch = timings.length;
        // A completion in a different version cannot confirm an earlier row.
        priorCompactions += Math.max(revisionItems, revisionRows);
        revisionItems = revisionRows = 0;
      }
      verified = true;
    }
    if (p?.thread_id && p.thread_id !== threadId) continue;
    if (row?.type === 'session_meta' || row?.type === 'turn_context') {
      if (typeof p?.cwd === 'string' && p.cwd) cwdMatches = relative(workspace, p.cwd) === '';
    }
    const turnId = identifier(p?.turn_id);
    const otherTurn = turn && turnId && turn !== turnId;
    if (row?.type === 'compacted' && p) {
      const windowId = identifier(p.window_id) ?? identifier(p.compaction_response_id);
      if (windowId && compactedWindows.has(windowId)) continue;
      if (windowId) compactedWindows.add(windowId);
      compactedRows++;
      if (++revisionRows >= revisionItems) { last = null; batch = timings.length; }
    }
    if (row?.type === 'token_usage_record' && p?.response_id) {
      if (responses.has(p.response_id)) continue;
      responses.add(p.response_id);
    }
    if (!otherTurn && (row?.type === 'turn_context' || row?.type === 'token_usage_record')) {
      if (typeof p?.model === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,63}$/i.test(p.model)) {
        if (row.type === 'turn_context' && p.model !== model) batch = timings.length;
        model = p.model;
        if (row.type === 'token_usage_record') {
          for (let i = batch; i < timings.length; i++) timings[i].model = model;
        }
      }
      if (row.type === 'token_usage_record') batch = timings.length;
    }
    if (row?.type !== 'event_msg' || !p) continue;
    if (p.type === 'task_started' || p.type === 'turn_started') {
      turn = turnId;
      batch = timings.length;
      windowTokens = count(p.model_context_window) || windowTokens;
    }
    if (!otherTurn && p.type === 'turn_aborted') batch = timings.length;
    if (!otherTurn && p.type === 'token_count' && p.info) {
      const info = p.info;
      const latest = usage(info.last_token_usage);
      if (latest) { last = latest; batch = timings.length; }
      windowTokens = count(info.model_context_window) || windowTokens;
      total = usage(info.total_token_usage) ?? total;
    }
    if (p.type === 'task_complete') {
      if (turnId && completed.has(turnId)) continue;
      if (turnId) completed.add(turnId);
      if (!otherTurn) batch = timings.length;
      if (p.error != null) continue;
      finishedTurns++;
      const first = count(p.time_to_first_token_ms), duration = count(p.duration_ms);
      latestTtftMs = duration !== null && first !== null && first > duration ? null : first;
    }
    if (otherTurn || p.type !== 'item_completed') continue;
    if (p.item?.type === 'ContextCompaction') {
      const itemId = identifier(p.item.id);
      if (itemId && completedItems.has(itemId)) continue;
      if (itemId) completedItems.add(itemId);
      if (++revisionItems > revisionRows) { last = null; batch = timings.length; }
    }
    if (p.item?.type !== 'AgentMessage') continue;
    if (p.item.id && seen.has(p.item.id)) continue;
    if (p.item.id) seen.add(p.item.id);
    const start = count(p.started_at_ms), end = count(p.completed_at_ms);
    const tokens = count(p.content_token_count);
    if (start !== null && end > start && tokens > 0) {
      timings.push({ model, ms: end - start, rate: tokens * 1000 / (end - start) });
    }
  }
  if (!verified) throw new Error('MISSING_HEADER');
  // Independent reference: find the lowest rate covering at least half the time.
  const recent = timings.filter(t => t.model === model).slice(-5);
  const totalMs = recent.reduce((sum, t) => sum + t.ms, 0);
  const eligible = recent.filter(t =>
    recent.reduce((sum, x) => sum + (x.rate <= t.rate ? x.ms : 0), 0) * 2 >= totalMs);
  const latestApproxTps = recent.length ? rounded(Math.min(...eligible.map(t => t.rate))) : null;
  return {
    cwdMatches, malformedLines, windowTokens, last, total,
    finishedTurns, latestCompletedTurnTtftMs: latestTtftMs,
    // Item timestamps bound a displayed message, not server-side decoding.
    timedAgentMessages: timings.length, latestTimedMessageApproxTps: latestApproxTps,
    compactions: priorCompactions + Math.max(revisionItems, revisionRows),
    compactionEvidence: { completedItemIds: completedItems.size, compactedRows },
  };
}

// Read each ancestor only up to its fork point and verify every boundary
// before passing its header to the independent reference calculation.
async function* segment(lines, threadId, previous) {
  let first = true;
  for await (const line of lines) {
    if (first) {
      let header;
      try { header = JSON.parse(line); } catch { throw new Error('INVALID_HEADER'); }
      if (header?.type !== 'session_meta' || header.payload?.id !== threadId) throw new Error('WRONG_THREAD');
      if (!followsHistory(header.payload, previous)) throw new Error('INCOMPLETE_HISTORY');
      first = false;
    }
    yield line;
  }
  if (first) throw new Error('MISSING_HEADER');
}

async function* sessionLines(workspace, activeBytes) {
  if (workspace.historyIncomplete) throw new Error('INCOMPLETE_HISTORY');
  const history = workspace.history ?? [];
  for (const [i, slice] of history.entries()) {
    const input = Readable.from(historyChunks(slice));
    try {
      yield* segment(createInterface({ input, crlfDelay: Infinity }), workspace.threadId, history[i - 1]);
    } catch { throw new Error('INCOMPLETE_HISTORY'); }
    finally { input.destroy(); }
  }
  const file = await open(workspace.rollout, 'r');
  try {
    // Bound the read even while the active client appends new messages.
    const bytes = activeBytes ?? (await file.stat()).size;
    if (!bytes) throw new Error('MISSING_HEADER');
    yield* segment(file.readLines({ end: bytes - 1, autoClose: false }), workspace.threadId, history.at(-1));
  } finally { await file.close(); }
}

export function summarizeWorkspace(workspace, activeBytes) {
  return summarize(sessionLines(workspace, activeBytes), workspace.threadId);
}

export async function probeThread(threadId, home) {
  const result = await resolveThread(threadId, home);
  if (result.state !== 'bound') {
    const errors = {
      'unsupported-id': 'INVALID_THREAD_ID', 'not-found': 'THREAD_NOT_FOUND',
      'ambiguous-file': 'AMBIGUOUS_THREAD', 'invalid-meta': 'INVALID_HEADER',
    };
    throw new Error(errors[result.state] ?? 'SESSION_READ_FAILED');
  }
  return summarizeWorkspace(result.workspace);
}

if (import.meta.main) {
  if (process.argv.length !== 4 || process.argv[2] !== '--thread') {
    console.error('Usage: node scripts/diagnostics/probe-session-record.mjs --thread <current-thread-uuid>');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await probeThread(process.argv[3]), null, 2));
    } catch (err) {
      console.error(/^[A-Z_]+$/.test(err.message) ? err.message : 'SESSION_READ_FAILED');
      process.exitCode = 1;
    }
  }
}
