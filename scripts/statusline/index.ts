import { disableStatusline, enableStatusline, inspectStatusline } from './configure.ts';
import { serve } from './provider.ts';

export { disableStatusline, enableStatusline, inspectStatusline } from './configure.ts';
export type { StatuslineState } from './configure.ts';

export async function statusline(args: string[], root: string): Promise<number> {
  const json = args.includes('--json');
  const envelope = (state: string, data: object | null, reason: string | null) => JSON.stringify({
    schemaVersion: 1, source: 'cli', observedAt: Date.now(), state, data, reason,
  });
  const [command = 'status', option, unexpected] = args.filter(arg => arg !== '--json');
  if (command === 'serve' && args.length === 1) {
    await serve(root);
    return 0;
  }
  // Older callers may still query or request the standard layout.
  const mode = 'standard';
  if (!unexpected && command === 'mode' && (!option || option === mode)) {
    console.log(json ? envelope('ready', { mode }, null) : '底栏模式 · ' + mode);
    return 0;
  }
  if (!unexpected && ((!option && ['status', 'disable'].includes(command)) ||
      (command === 'enable' && (!option || option === '--replace')))) {
    const result = command === 'disable' ? await disableStatusline(root) :
      command === 'enable' ? await enableStatusline(root, option === '--replace') : await inspectStatusline(root);
    const denied = result.state === 'conflict' || (command === 'enable' && result.state !== 'registered');
    const message = command === 'disable' && !denied ? '已保留原有底栏设置。' : result.reason;
    console.log(json ? envelope(denied ? 'unavailable' : 'ready', { registration: result.state, mode }, message) : message);
    return denied ? 3 : 0;
  }
  const usage = command === 'mode' ? '底栏固定使用标准模式，无法切换。' :
    'codex-pt statusline status | enable [--replace] | disable [--json]';
  if (json) console.log(envelope('invalid', null, usage));
  else console.error(usage);
  return 2;
}
