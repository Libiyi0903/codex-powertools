import { relative } from 'node:path';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';

try {
  const id = process.env.CODEX_THREAD_ID;
  if (!id) throw new Error('Thread required');
  const result = await resolveThread(id);
  const cwdMatches = result.state === 'bound' && relative(process.cwd(), result.workspace.cwd) === '';
  console.log(JSON.stringify({ state: result.state, cwdMatches }));
  if (!cwdMatches) process.exitCode = 1;
} catch {
  console.error('需要在含 CODEX_THREAD_ID 的当前 Codex 会话中验证。');
  process.exitCode = 1;
}
