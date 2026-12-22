import { stat } from 'node:fs/promises';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { discover } from '../../src/adapters/git/git-command.ts';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';

// Deliberate, read-only diagnostic for the invoking session. Do not expose
// directory or branch names, identifiers, paths or transcript content.
async function check() {
  const match = await resolveThread(process.env.CODEX_THREAD_ID ?? '');
  if (match.state !== 'bound') throw new Error('No binding');
  const reader = new MetricsReader(match.workspace);
  const inherited = match.workspace.history?.reduce((bytes, slice) => bytes + slice.bytes, 0) ?? 0;
  const max = 4 + Math.ceil(((await stat(match.workspace.rollout)).size + inherited) / (2 * 1024 * 1024));
  for (let n = 0; n < max; n++) {
    const read = await reader.read();
    if (read === 'unavailable') break;
    if (read === 'loading') continue;
    const state = reader.activity();
    const listing = await discover(state.cwd, state.roots);
    if (!await reader.isCurrent()) continue;
    return {
      verified: true, matchesProcessFolder: listing.directory === process.cwd(), task: state.task,
      repositories: listing.repos.length, incomplete: listing.incomplete, folderOnly: listing.repos.length === 0,
    };
  }
  throw new Error('Incomplete read');
}

try {
  console.log(JSON.stringify(await check()));
} catch {
  console.error('当前本地会话或工作目录无法完整核对。');
  process.exitCode = 1;
}
