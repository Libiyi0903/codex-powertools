import { realpath } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import type { LocalPeriod, LocalView, OriginFilter } from '../../src/contracts/local-usage.ts';
import type { QuotaOwner } from '../../src/contracts/quota.ts';
import type { Accounts } from './accounts.ts';
import { linuxPrivateHome } from './linux-paths.ts';
import { count, originNames, problem, ready, time } from './output.ts';
import type { Result, Source } from './output.ts';

export type Member = Required<QuotaOwner>;
export type UsageContext = { home: string; accounts: Accounts };
export type UsageOptions = { period: LocalPeriod; origin: OriginFilter; workspace: boolean };

export function sameMember(a: Member, b?: QuotaOwner) {
  return a.binding === b?.binding && a.member === b.member;
}

function accountIssue(source: Source, state: string) {
  switch (state) {
    case 'identity': return problem(source, '身份或工作空间无法核验，未显示其他账号的数据。');
    case 'signed-out': return problem(source, '请在目标 Codex CLI 中登录后重试。');
    case 'unsupported': return problem(source, '当前登录方式或 CLI 版本不支持这项查询。');
    case 'timeout': case 'network': case 'failed': return problem(source, '读取失败或超时，请稍后重试。', 'failed');
    case 'expired': case 'no-limits': return problem(source, '当前账号暂无有效的限额记录。');
    default: return problem(source, 'Codex CLI 不可用，请用 codex-pt doctor 检查环境。');
  }
}

export async function quota(ctx: UsageContext, details: boolean, signal: AbortSignal,
    verified?: (owner: Member, expiresAt: number) => void): Promise<Result> {
  const { result, personal, owner } = await ctx.accounts.quota(signal, details);
  if (result.state !== 'ready') return accountIssue('cli', result.state);
  if (owner?.member) verified?.({ binding: owner.binding, member: owner.member },
    Math.min(...result.windows.map(w => w.resetsAt === null ? Infinity : w.resetsAt * 1000)));
  const percent = (n: number) => n > 0 && n < .01 ? '<0.01' : n < 100 && n > 99.99 ? '>99.99' : count(n);
  const lines = result.windows.map(w => (w.minutes === 10080 ? '周限额' : w.minutes === 300 ? '5 小时' : w.minutes + ' 分钟') +
    '  剩余 ' + percent(w.remaining) + '%  重置 ' + time(w.resetsAt === null ? null : w.resetsAt * 1000));
  if (details) {
    lines.push('可用重置卡 ' + count(personal?.availableCount ?? null) + ' 张（只读）');
    for (const credit of personal?.credits ?? []) lines.push('  发放 ' + time(credit.grantedAt * 1000) +
      '  到期 ' + time(credit.expiresAt === null ? null : credit.expiresAt * 1000));
  }
  return ready('cli', { windows: result.windows, ...(details ? { resetCards: personal ?? null } : {}) },
    lines, details && personal?.details !== 'complete' ? '重置卡明细不完整。' : undefined);
}

// Each read is scoped to a single CODEX_HOME. A temporary worker keeps SQLite,
// decompression and large archives off the TUI event loop. Closing tears down
// the worker and any pending scan immediately.
async function scan(ctx: UsageContext, owner: Member, reset: number | undefined, signal: AbortSignal) {
  const { localSource } = await import('../../src/backend/overview/local-usage-controller.ts');
  signal.throwIfAborted();
  if (process.platform === 'linux' && linuxPrivateHome(ctx.home) !== ctx.home) throw new Error('Unverified local data root');
  const reader = localSource(ctx.home, ctx.accounts.salt, { splitByOrigin: true })(owner);
  const close = () => reader.close();
  const timeout = setTimeout(close, 60_000);
  signal.addEventListener('abort', close, { once: true });
  try { return await reader.read(reset); }
  finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', close);
    close();
  }
}

export function presentUsage(view: LocalView, { period, origin }: UsageOptions) {
  if (view.state !== 'ready') return problem('local', '未能读取本机用量索引，未将缺失记录当作零。', 'failed');
  const ranges = origin === 'all' ? view.ranges : view.byOrigin?.[origin];
  const s = ranges?.[period];
  if (!s) return problem('local', period === 'cycle' ? '没有可核验的周重置时间。可用 codex-pt usage --period 7d。' : '暂无可核验的统计区间。');
  const unknown = view.byOrigin?.unknown[period]?.requests;
  const incompleteOrigin = !!unknown && (origin === 'desktop' || origin === 'cli');
  const partial = view.partial || !!s.missingUsage || !!s.pendingUsage || incompleteOrigin;
  const known = !partial || s.requests > 0;
  const requests = known ? s.requests : null;
  const tokens = known ? s.tokens : null;
  const input = known ? s.input : null, output = known ? s.output : null, cache = known ? s.cache : null;
  const models = s.models.map(({ model, requests, tokens }) => ({ model, requests, tokens }));
  const lines = [
    originNames[origin] + '  ' + time(s.start) + ' — ' + time(s.end),
    '响应 ' + count(requests) + '  Token ' + count(tokens) + '  输出 ' + count(output),
    '输入 ' + count(input) + '  其中缓存读取 ' + count(cache),
    '标准 API 参考费用（估算） ' + (s.cost === null ? '—' : '$' + s.cost.toFixed(6) + '，已定价 ' + s.priced + ' 次'),
  ];
  if (unknown) lines.push('来源未知 ' + unknown + ' 条，仅计入本机合并与来源未知。');
  const label = period === 'week' ? '7d' : period === 'month' ? '30d' : period;
  return ready('local', { period: label, origin, start: s.start, end: s.end, requests, tokens, input, output, cache,
    unknownOrigin: unknown === undefined || (partial && !unknown) ? null : unknown,
    referenceCost: { estimated: true, usd: s.cost, priced: known ? s.priced : null, priceDate: view.priceDate },
    models }, lines, partial ? '部分记录未能核验，仅展示已读取小计。' : undefined, view.checkedAt);
}

export async function usage(ctx: UsageContext, options: UsageOptions, signal: AbortSignal,
    verified?: (owner: Member, view: LocalView, reset?: number) => void) {
  const account = ctx.accounts;
  const owner = await account.identity(signal);
  const source = options.workspace ? 'workspace' : 'local';
  if (owner.state !== 'ready') return accountIssue(source, owner.state);
  if (options.workspace) {
    const view = await account.workspace(signal, owner.owner);
    if (view.state !== 'ready') return accountIssue(source, view.state);
    return ready('workspace', { days: view.days }, ['官方工作空间日汇总（与本机分开）',
      ...(view.days.length ? view.days.map(d => d.startDate + '  ' + count(d.tokens) + ' Token') : ['暂无每日读数'])],
      view.days.some(d => d.tokens === null) ? '部分日期的汇总不完整。' : undefined, view.checkedAt);
  }
  let reset: number | undefined;
  if (options.period === 'cycle') {
    const reading = await account.quota(signal, false);
    if (reading.result.state !== 'ready' && !['no-limits','expired'].includes(reading.result.state))
      return accountIssue('local', reading.result.state);
    if (reading.result.state === 'ready' && !sameMember(owner.owner, reading.owner)) return accountIssue('local', 'identity');
    const at = reading.result.state === 'ready' && reading.result.windows.find(w => w.minutes === 10080)?.resetsAt;
    if (!at || at * 1000 <= Date.now()) return problem('local', '没有可核验的周重置时间。可用 codex-pt usage --period 7d。');
    reset = at * 1000;
  }
  const view = await scan(ctx, owner.owner, reset, signal);
  signal.throwIfAborted();
  const after = await account.identity(signal);
  if (after.state !== 'ready' || !sameMember(owner.owner, after.owner)) return accountIssue('local', 'identity');
  if (reset && Date.now() >= reset) return accountIssue('local', 'expired');
  if (view.state === 'ready') verified?.(owner.owner, view, reset);
  return presentUsage(view, options);
}

export async function session(ctx: UsageContext, id: string | undefined, signal: AbortSignal) {
  const { threadPattern } = await import('../../src/adapters/local-session/rollout-history.ts');
  if (!id || !threadPattern.test(id)) return problem('local', '请使用 --thread 指定有效的当前会话 ID。', id ? 'invalid' : 'unavailable');
  const before = await ctx.accounts.identity(signal);
  if (before.state !== 'ready') return accountIssue('local', before.state);
  const [{ resolveThread, verifyWorkspaceIndex }, { ownedRollout }, { MetricsReader }] = await Promise.all([
    import('../../src/adapters/local-session/thread-index.ts'), import('../../src/adapters/local-session/usage-index.ts'),
    import('../../src/backend/metrics/metrics-reader.ts'),
  ]);
  const home = await realpath(ctx.home);
  if (process.platform === 'linux' && (home !== ctx.home || linuxPrivateHome(home) !== home))
    return accountIssue('local', 'identity');
  const found = await resolveThread(id, home);
  if (found.state !== 'bound') return problem('local', '未找到可核验的本机活动会话。');
  const w = found.workspace;
  const belongs = () => ownedRollout(home, ctx.accounts.salt, before.owner, w.threadId, w.rollout);
  if (!belongs()) return accountIssue('local', 'identity');
  const reader = new MetricsReader(w);
  try {
    const deadline = performance.now() + 30_000;
    const live = () => !signal.aborted && performance.now() < deadline;
    while (live()) {
      const view = await reader.readBurst(live);
      if (view === 'loading') { await setImmediate(); continue; }
      if (view === 'unavailable') return problem('local', '活动会话的用量暂时不可用。');
      const after = await ctx.accounts.identity(signal);
      if (after.state !== 'ready' || !sameMember(before.owner, after.owner) || !await verifyWorkspaceIndex(w, home) || !belongs())
        return accountIssue('local', 'identity');
      if (!await reader.isCurrent()) return problem('local', '读取期间会话有新内容，请重新查询。', 'failed');
      const { model, used, window, total, responses, speed, turns } = view;
      const display = model && /^(?:gpt-|o[1-9]|codex-)[a-z0-9.-]{0,60}$/i.test(model) ? model : null;
      return ready('local', { model: display, used, window, total, responses, turns, speed: { estimated: true, tokensPerSecond: speed } }, [
        '模型 ' + (display ?? '—') + '  上下文 ' + count(used) + ' / ' + count(window),
        '响应 ' + count(responses) + '  总 Token ' + count(total?.total ?? null),
        '输入 ' + count(total?.input ?? null) + '  其中缓存读取 ' + count(total?.cached ?? null) + '  输出 ' + count(total?.output ?? null),
        '近期估算速度 ' + count(speed) + ' tok/s',
      ], view.partial || w.historyIncomplete ? '会话记录不完整。' : undefined);
    }
    return problem('local', '读取会话超时。', 'failed');
  } finally { await reader.close(); }
}
