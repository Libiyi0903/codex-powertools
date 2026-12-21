import { isAbsolute, relative, sep } from 'node:path';
import type { Branch, Discovery, Inspection, Repository } from '../../adapters/git/git-command.ts';
import type { Activity } from '../session/session-activity.ts';

export type Live = Omit<Activity, 'latestTask'> & { generation: number; desktopEpoch: number };
export type Listing = {
  found: Discovery; choices: Map<string, Repository>; selected?: Repository; head?: string;
  details?: Inspection; branches: Map<string, Branch>;
};
export type Review = {
  id: string; repo: Repository; from: string; oid: string; target: Branch; expires: number; context: string;
};
export const unavailable = '暂时无法核对仓库状态，请重新打开分支菜单重试';

export function inside(root: string, cwd: string) {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

export function blocked(state: Live, listing: Listing) {
  if (listing.details?.branches.length === 1 && listing.details.branches[0]?.name === listing.details.head) {
    return '没有其他本地分支可切换';
  }
  if (state.task === 'busy') return '任务执行中，仅可查看分支';
  if (state.task !== 'idle') return '无法确认任务状态，仅可查看分支';
  if (listing.found.incomplete) return '未能核对所有工作目录，仅可查看分支';
  if (!listing.details) return unavailable;
  return listing.details.blocked;
}

