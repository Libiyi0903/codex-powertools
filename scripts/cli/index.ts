import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { localPath } from '../../src/backend/session/session-activity.ts';
import type { LocalPeriod, OriginFilter } from '../../src/contracts/local-usage.ts';
import { accounts, resolveCli } from './accounts.ts';
import { linuxPrivateHome } from './linux-paths.ts';
import { dashboard } from './dashboard.ts';
import { printResult, problem } from './output.ts';
import type { Source } from './output.ts';
import { desktop, doctor, gitStatus, isAction, radar } from './system.ts';
import { quota, session, usage } from './usage.ts';
import type { UsageOptions } from './usage.ts';

const periods: Record<string, LocalPeriod> = { cycle: 'cycle', today: 'today', '7d': 'week', '30d': 'month', '24h': '24h', latest: 'latest' };
const validOrigin = (origin: string): origin is OriginFilter => ['all', 'desktop', 'cli', 'unknown'].includes(origin);
const schemas: Record<string, string[]> = {
  doctor: [], radar: [], git: [], desktop: [], session: ['thread'], quota: ['details'],
  usage: ['period', 'origin', 'source'], dashboard: ['period', 'origin'],
};

function parse(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true, strict: true, options: {
      json: { type: 'boolean' }, details: { type: 'boolean' }, thread: { type: 'string' },
      period: { type: 'string' }, origin: { type: 'string' }, source: { type: 'string' },
    },
  });
  const [command, action] = positionals;
  if (!command || !Object.hasOwn(schemas, command)) return;
  if (positionals.length !== (['git', 'desktop'].includes(command) ? 2 : 1)) return;
  if (command === 'git' && action !== 'status' || command === 'desktop' && !isAction(action!)) return;
  const allowed = new Set(['json', ...schemas[command]!]);
  for (const token of tokens) {
    if (token.kind === 'option-terminator' || token.kind === 'option' && !allowed.delete(token.name)) return;
  }
  const { origin = 'all', source = 'local', period = 'cycle', thread } = values;
  if (!validOrigin(origin) || !Object.hasOwn(periods, period) || thread === '') return;
  if (source !== 'workspace' && source !== 'local') return;
  if (source === 'workspace' && (values.period !== undefined || values.origin !== undefined)) return;
  const options: UsageOptions = { origin, period: periods[period]!, workspace: source === 'workspace' };
  return { command, action, options, thread, details: !!values.details };
}

export async function runCli(args: string[], root: string, updateHint?: () => Promise<string>): Promise<number> {
  const json = args.includes('--json');
  let request;
  try { request = parse(args); } catch { /* parser diagnostics may echo sensitive arguments */ }
  if (!request) return printResult(problem('environment', '参数无效。请查看 codex-pt --help。', 'invalid'), json);
  const { command, action, thread, options, details } = request;
  const controller = new AbortController();
  const signal = controller.signal;
  let source: Source = 'environment';
  try {
    if (command === 'doctor') return printResult(await doctor(root, resolveCli()), json);
    if (command === 'desktop' && action && isAction(action)) {
      source = 'desktop';
      return printResult(await desktop(root, action), json);
    }
    if (command === 'git') {
      source = 'git';
      return printResult(await gitStatus(signal), json);
    }
    if (command === 'radar') {
      source = 'radar';
      return printResult(await radar(signal), json);
    }
    if (command === 'dashboard' && (json || !process.stdin.isTTY || !process.stdout.isTTY))
      return printResult(problem('environment', '面板需要交互终端，请用 codex-pt usage --period 7d --json 或 codex-pt quota。'), json);
    const raw = process.env.CODEX_HOME ?? join(homedir(), '.codex');
    const home = process.platform === 'linux' ? linuxPrivateHome(raw) : localPath(raw);
    if (!home) return printResult(problem('environment', process.platform === 'linux'
      ? '无法确认 CODEX_HOME 为本机私有目录。请检查绝对路径、共享挂载、链接、目录归属及组和其他用户的写权限。'
      : '请将 CODEX_HOME 指向本机绝对路径。'), json);
    const ctx = { home, accounts: accounts(home, resolveCli()) };
    if (command === 'dashboard') return await dashboard(ctx, options, updateHint?.());
    source = command === 'quota' ? 'cli' : options.workspace ? 'workspace' : 'local';
    const result = command === 'quota' ? await quota(ctx, details, signal) :
      command === 'session' ? await session(ctx, thread ?? process.env.CODEX_THREAD_ID, signal) :
        await usage(ctx, options, signal);
    return printResult(result, json);
  } catch {
    return printResult(problem(source, '读取失败，请检查本机安装与访问权限。', 'failed'), json);
  } finally { controller.abort(); }
}
