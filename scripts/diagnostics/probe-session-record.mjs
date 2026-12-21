// Read-only diagnostic. Supply one known thread, never pick the newest file or infer an account.
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

const tokenKeys = [
  'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens',
];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const rounded = n => Math.round(n * 100) / 100;

function usage(raw) {
  if (!raw) return null;
  const stats = Object.fromEntries(tokenKeys.map(k => [k, count(raw[k])]));
  const { input_tokens: input, cached_input_tokens: cached } = stats;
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
  let segmentCount = 0, latestApproxTps = null, latestTtftMs = null;
  let cwdMatches = null, malformedLines = 0, finishedTurns = 0;
  let compactedRows = 0;
  const compactions = new Set();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      if (!verified) throw new Error('INVALID_HEADER');
      malformedLines++;
      continue;
    }
    const p = row?.payload;
    if (!verified || row?.type === 'session_meta') {
      if (row?.type !== 'session_meta' || p?.id !== threadId) throw new Error('WRONG_THREAD');
      verified = true;
    }
    if (p?.thread_id && p.thread_id !== threadId) continue;
    if (row?.type === 'session_meta' || row?.type === 'turn_context') {
      if (typeof p?.cwd === 'string' && p.cwd) cwdMatches = relative(workspace, p.cwd) === '';
    }
    if (row?.type === 'compacted') compactedRows++;
    if (row?.type !== 'event_msg' || !p) continue;
    if (p.type === 'token_count' && p.info) {
      const info = p.info;
      windowTokens = count(info.model_context_window) || null;
      last = usage(info.last_token_usage);
      total = usage(info.total_token_usage);
    }
    if (p.type === 'task_complete') {
      finishedTurns++;
      latestTtftMs = count(p.time_to_first_token_ms);
    }
    if (p.type !== 'item_completed') continue;
    if (p.item?.type === 'ContextCompaction' && p.item.id) compactions.add(p.item.id);
    if (p.item?.type !== 'AgentMessage') continue;
    const start = count(p.started_at_ms), end = count(p.completed_at_ms);
    const tokens = count(p.content_token_count);
    if (start !== null && end > start && tokens > 0) {
      segmentCount++;
      latestApproxTps = rounded(tokens * 1000 / (end - start));
    }
  }
  if (!verified) throw new Error('MISSING_HEADER');
  return {
    cwdMatches, malformedLines, windowTokens, last, total,
    finishedTurns, latestCompletedTurnTtftMs: latestTtftMs,
    // Item timestamps bound a displayed message, not server-side decoding.
    timedAgentMessages: segmentCount, latestTimedMessageApproxTps: latestApproxTps,
    // These sources can overlap. Never sum them or infer support from zero.
    compactionEvidence: { completedItemIds: compactions.size, compactedRows },
  };
}

export async function probeThread(threadId, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  // The UUIDv7 timestamp determines the starting day of the rollout.
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(threadId)) {
    throw new Error('INVALID_THREAD_ID');
  }
  const date = new Date(parseInt(threadId.replaceAll('-', '').slice(0, 12), 16));
  const days = new Set([date.toLocaleDateString('sv-SE'), date.toISOString().slice(0, 10)]);
  const matches = [];
  for (const day of days) {
    const dir = join(home, 'sessions', ...day.split('-'));
    const pattern = new RegExp('^rollout-' + day + 'T\\d{2}-\\d{2}-\\d{2}-' + threadId + '\\.jsonl$');
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    for (const file of entries) {
      if (file.isFile() && pattern.test(file.name)) matches.push(join(dir, file.name));
    }
  }
  if (matches.length !== 1) throw new Error(matches.length ? 'AMBIGUOUS_THREAD' : 'THREAD_NOT_FOUND');
  const file = await open(matches[0], 'r');
  try {
    const { size } = await file.stat();
    if (!size) throw new Error('MISSING_HEADER');
    // Bound the read even while the active client appends new messages.
    return await summarize(file.readLines({ end: size - 1, autoClose: false }), threadId);
  } finally {
    await file.close();
  }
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
