import { createHmac } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { visibleChat } from '../../adapters/local-session/extension-chat.ts';
import { codexHome, type Workspace } from '../../adapters/local-session/thread-index.ts';
import type { ExportTurn } from '../../contracts/enhancements.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { HandoffHost, Request } from '../session-handoff/host.ts';
import { readExtensionProjectFacts } from './extension-chat-project.ts';

export { readExtensionProjectFacts };

function guard(workspace: Workspace, owner: QuotaOwner, isCurrent: () => boolean) {
  const { binding, member } = owner;
  const { threadId, rollout, cwd } = workspace;
  return () => isCurrent() === true && binding === owner.binding && member === owner.member &&
    threadId === workspace.threadId && rollout === workspace.rollout && cwd === workspace.cwd;
}

async function load(workspace: Workspace, salt: string, owner: QuotaOwner | undefined,
    isCurrent: () => boolean, home: string, selected?: ReadonlySet<string>) {
  try {
    if (!salt || !owner?.binding || !owner.member || workspace.historyIncomplete) return null;
    const current = guard(workspace, owner, isCurrent);
    if (!current()) return null;
    const result = await visibleChat(workspace, salt, { binding: owner.binding, member: owner.member }, current, await realpath(home), selected);
    return current() ? result : null;
  } catch {
    // Parse errors may contain private data. Never expose raw errors or partial results.
    return null;
  }
}

// Called only on an explicit export action. isCurrent must cover the owner,
// window, pane, binding revision and feature permission throughout the read.
export async function readExtensionChat(workspace: Workspace, salt: string, owner: QuotaOwner | undefined,
    isCurrent: () => boolean, home = codexHome()): Promise<ExportTurn[] | null> {
  return (await load(workspace, salt, owner, isCurrent, home))?.turns ?? null;
}

type HistoryPort = Required<Pick<HandoffHost, 'list' | 'read' | 'facts'>>;

// No retained transcripts between calls. A fresh scan proves that the selected
// ordinal keys still refer to the same active version, scope and pane.
export function extensionChatHistory(workspace: Workspace, salt: string, owner: QuotaOwner | undefined,
    current: (request: Request) => boolean, home = codexHome()): HistoryPort {
  async function scan(request: Request, selected: ReadonlySet<string>) {
    const { operation, revision, source } = request;
    const valid = () => !request.signal.aborted && current(request);
    const result = await load(workspace, salt, owner, valid, home, selected);
    if (!result || !valid()) throw new Error('无法核实当前会话');
    const { window, pane, thread, project, scope, generation } = source;
    const snapshot = createHmac('sha256', salt)
      .update(JSON.stringify([window, pane, thread, project, scope, generation, result.version])).digest('hex');
    return { receipt: { operation, revision, source, snapshot }, keys: result.keys, turns: result.turns };
  }
  return {
    async facts(request) {
      const { operation, revision, source, signal } = request;
      const valid = () => !signal.aborted && current(request);
      const facts = await readExtensionProjectFacts(workspace, salt, owner, valid, home, signal);
      if (!facts || !valid()) throw new Error('无法核实当前项目');
      return { operation, revision, source, facts };
    },
    async list(request, cursor) {
      if (cursor !== null) throw new Error('无可用的下一页');
      const { receipt, keys } = await scan(request, new Set());
      return { ...receipt, total: keys.length, next: null,
        entries: keys.map((key, i) => ({ key, position: i + 1 })).reverse() };
    },
    async read(request, snapshot, keys) {
      const selected = new Set(keys);
      if (!selected.size || selected.size !== keys.length) throw new Error('请重新选择轮次');
      const { receipt, turns } = await scan(request, selected);
      if (snapshot !== receipt.snapshot || turns.length !== selected.size) throw new Error('会话已变化，请重新选择轮次');
      return { ...receipt, visibleFinalOnly: true, complete: true, turns };
    },
  };
}
