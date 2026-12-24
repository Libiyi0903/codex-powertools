import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import type { LocalView, OriginFilter } from '../../src/contracts/local-usage.ts';
import { count, originNames, plain, problem, time } from './output.ts';
import type { Result } from './output.ts';
import { gitStatus, radar } from './system.ts';
import { presentUsage, quota, sameMember, usage } from './usage.ts';
import type { Member, UsageContext, UsageOptions } from './usage.ts';

const tabs = ['概览', '额度', '模型', 'Git', '雷达'];
const origins: OriginFilter[] = ['all', 'desktop', 'cli', 'unknown'];
type Entry = { result: Result; owner?: Member; local?: LocalView; reset?: number };

function clip(line: string, width: number) {
  let text = '', size = 0;
  for (const ch of plain(line)) {
    size += ch.codePointAt(0)! > 255 ? 2 : 1;
    if (size > width) break;
    text += ch;
  }
  return text;
}

function content(entry: Entry, options: UsageOptions, models: boolean) {
  if (entry.reset && Date.now() >= entry.reset) return problem(entry.result.source, '原限额周期已过，请按 R 刷新。');
  if (!entry.local) return entry.result;
  const result = presentUsage(entry.local, options);
  if (models && entry.local.state === 'ready') {
    const { origin, period } = options;
    const summary = (origin === 'all' ? entry.local.ranges : entry.local.byOrigin?.[origin])?.[period];
    if (summary) {
      result.lines = [result.lines[0]!, '按 Token 排序 · 最多 8 个模型',
        ...summary.models.map(m => m.model + '  响应 ' + count(m.requests) + '  Token ' + count(m.tokens))];
      if (!summary.models.length) result.lines.push('暂无已核验的模型用量。');
    }
  }
  return result;
}

export async function dashboard(ctx: UsageContext, initial: UsageOptions, updateHint?: Promise<string>,
    input = process.stdin, output = process.stdout) {
  let selected = 0, offset = 0, hint = '', done = false;
  const options = { ...initial };
  const cache = new Map<number, Entry>();
  const page = () => selected === 2 ? 0 : selected;
  const privatePage = () => page() === 0 || page() === 1;
  let current: Entry | undefined;
  let pending: AbortController | undefined;
  let watcher: FSWatcher | undefined;

  function draw() {
    if (done) return;
    const lines = [
      'Codex Powertools   ' + tabs.map((s, i) => i === selected ? '[' + s + ']' : s).join('  '),
      '← → 翻页   ↑ ↓ 滚动   R 刷新   Q 退出',
    ];
    if (hint) lines.push(hint);
    if (page() === 0) lines.push('1 合并  2 桌面  3 CLI  4 未知   ·  ' + originNames[options.origin] + '   7 近七天  C 周期');
    const result = current && content(current, options, selected === 2);
    lines.push(result ? '读取时间  ' + time(result.observedAt) : '正在读取…');
    const body = result ? [...result.lines, ...(result.reason ? [result.reason] : [])] : [];
    const rows = Math.max(1, (output.rows || 24) - 1);
    const room = Math.max(1, rows - lines.length);
    offset = Math.max(0, Math.min(offset, body.length - room));
    lines.push(...body.slice(offset, offset + room));
    output.write('\x1b[H\x1b[2J' + lines.slice(0, rows).map(line => clip(line, (output.columns || 80) - 1)).join('\r\n'));
  }

  function invalidate() {
    cache.delete(0);
    cache.delete(1);
    if (!privatePage()) return;
    pending?.abort();
    current = { result: problem('cli', '登录状态可能已变更，请按 R 重新读取。') };
    draw();
  }

  async function load(refresh = false) {
    pending?.abort();
    const key = page();
    const { signal } = pending = new AbortController();
    current = undefined;
    offset = 0;
    draw();
    if (refresh) cache.delete(key);
    let entry = cache.get(key);
    try {
      // A filesystem notification is an early invalidation, never proof that
      // the same workspace member is still active.
      if (entry?.owner) {
        const check = await ctx.accounts.identity(signal);
        if (signal.aborted) return;
        if (check.state !== 'ready' || !sameMember(entry.owner, check.owner)) {
          cache.delete(0);
          cache.delete(1);
          entry = undefined;
        } else if (entry.reset && Date.now() >= entry.reset) entry = undefined;
      }
      if (!entry) {
        if (key === 0) {
          let local: LocalView | undefined, owner: Member | undefined, reset: number | undefined;
          const result = await usage(ctx, { ...options }, signal, (id, view, at) => { owner = id; local = view; reset = at; });
          entry = { result, local, owner, reset };
        } else if (key === 1) {
          let owner: Member | undefined, reset: number | undefined;
          const result = await quota(ctx, false, signal, (id, at) => { owner = id; reset = at; });
          entry = { result, owner, reset };
        } else entry = { result: await (key === 3 ? gitStatus(signal) : radar(signal)) };
        if (signal.aborted) return;
        if (entry.result.data && (!privatePage() || entry.owner)) cache.set(key, entry);
      }
      current = entry;
    } catch {
      if (signal.aborted) return;
      current = { result: problem('environment', '读取失败，请按 R 重试。', 'failed') };
    }
    draw();
  }

  const wasRaw = input.isRaw;
  const wasFlowing = input.readableFlowing;
  const exit = Promise.withResolvers<void>();
  const finish = () => exit.resolve();
  function key(chunk: Buffer | string) {
    const value = chunk.toString().toLowerCase();
    if (value === 'q' || value.includes('\x03')) return finish();
    if (value === '\x1b[d' || value === '\x1b[c') {
      selected = (selected + (value.endsWith('c') ? 1 : -1) + tabs.length) % tabs.length;
      void load();
    } else if (value === '\x1b[a' || value === '\x1b[b') {
      offset += value.endsWith('b') ? 1 : -1;
      draw();
    } else if (value === 'r') void load(true);
    else if (page() === 0 && (value === '7' || value === 'c')) {
      options.period = value === '7' ? 'week' : 'cycle';
      void load(true);
    } else if (page() === 0 && /^[1-4]$/.test(value)) {
      options.origin = origins[Number(value) - 1]!;
      offset = 0;
      draw();
    }
  }

  try {
    try {
      watcher = watch(ctx.home, { persistent: false }, (_event, name) => {
        if (!name || /^(auth|accounts)\.json$/i.test(name)) invalidate();
      });
      watcher.on('error', invalidate);
    } catch { /* no readable home, do not attempt to create one */ }
    input.setRawMode(true);
    input.on('data', key).once('end', finish).once('close', finish);
    output.on('resize', draw);
    process.once('SIGINT', finish).once('SIGTERM', finish);
    output.write('\x1b[?1049h\x1b[?25l');
    input.resume();
    void updateHint?.then(value => { if (!done && value) { hint = value; draw(); } }).catch(() => {});
    void load();
    await exit.promise;
    return 0;
  } finally {
    done = true;
    pending?.abort();
    watcher?.close();
    input.off('data', key).off('end', finish).off('close', finish);
    output.off('resize', draw);
    process.off('SIGINT', finish).off('SIGTERM', finish);
    if (!wasFlowing) input.pause();
    try { input.setRawMode(!!wasRaw); }
    finally { output.write('\x1b[?25h\x1b[?1049l'); }
  }
}
