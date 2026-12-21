import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import { branchLabel, discover, folderName, inspect, openDirectory, sameRepo, switchBranch } from './git.ts';
import type { Branch, Discovery, Inspection, Repository } from './git.ts';
import type { Activity } from './activity.ts';

export type GitAction = {
  seq: number; kind: 'open' | 'list' | 'choose' | 'prepare' | 'confirm' | 'close'; id?: string;
};
export type GitView = {
  seq: number; scope: string; waiting: boolean; directory: string; folder: string;
  choices: { id: string; path: string; label: string }[];
  selected?: string; head?: string; linked?: boolean;
  branches?: { id: string; name: string; occupied?: string; unsafe?: boolean }[];
  blocked?: string; notice?: string;
  review?: { id: string; root: string; from: string; to: string };
};

type Live = Omit<Activity, 'latestTask'> & { generation: number; desktopEpoch: number };
type Listing = {
  found: Discovery; choices: Map<string, Repository>; selected?: Repository; head?: string;
  details?: Inspection; branches: Map<string, Branch>;
};
type Review = {
  id: string; repo: Repository; from: string; oid: string; target: Branch; expires: number; context: string;
};
type Guard = (seq: number, root?: string, taskEpoch?: number) => Promise<boolean | string>;
const switching = new Set<string>();
const changed = '仓库、分支或任务状态已变化，请重新选择';
const unavailable = '暂时无法核对仓库状态，请重新打开分支菜单重试';

export function inside(root: string, cwd: string) {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function blocked(state: Live, listing: Listing) {
  if (listing.details?.branches.length === 1 && listing.details.branches[0]?.name === listing.details.head) {
    return '没有其他本地分支可切换';
  }
  if (state.task === 'busy') return '任务执行中，仅可查看分支';
  if (state.task !== 'idle') return '无法确认任务状态，仅可查看分支';
  if (listing.found.incomplete) return '未能核对所有工作目录，仅可查看分支';
  if (!listing.details) return unavailable;
  return listing.details.blocked;
}

function sameSet(a: Discovery, b: Discovery) {
  return a.directory === b.directory && a.repos.length === b.repos.length &&
    a.repos.every((repo, index) => sameRepo(repo, b.repos[index]!));
}

async function readListing(state: Live, prior: Listing | undefined, choice: Repository | undefined, menu: boolean) {
  const found = await discover(state.cwd, state.roots);
  const unchanged = prior && sameSet(prior.found, found);
  const choices = unchanged ? prior.choices : new Map(found.repos.map(r => [randomUUID() as string, r]));
  const last = choice ?? prior?.selected;
  const only = found.repos.length === 1 ? found.repos[0] : undefined;
  const selected = unchanged && last ? found.repos.find(r => sameRepo(r, last)) :
    only && inside(only.root, found.directory) ? only : undefined;
  const listing: Listing = { found, choices, selected, branches: new Map() };
  if (selected) {
    if (menu) {
      listing.details = await inspect(selected);
      listing.head = listing.details.head;
      const canReuse = prior?.selected && sameRepo(selected, prior.selected);
      const ids = new Map(canReuse ? [...prior!.branches].map(([id, b]) => [b.name, { id, oid: b.oid }]) : []);
      for (const branch of listing.details.branches) {
        const old = ids.get(branch.name);
        listing.branches.set(old?.oid === branch.oid ? old.id : randomUUID(), branch);
      }
    } else listing.head = await branchLabel(selected);
  }
  return listing;
}

// A controller belongs to exactly one verified reader, window and DOM
// revision. The page can send opaque IDs, never Git arguments or paths.
export class GitController {
  readonly #guard: Guard;
  readonly #open: typeof openDirectory;
  #state?: Live;
  #listing?: Listing;
  #review?: Review;
  #notice?: string;
  #seq = 0;
  #scope = '';
  #version = 0;
  #menu = false;
  #next = 0;
  #job?: Promise<void>;
  #interactive = false;
  #writing?: Promise<void>;
  #closed = false;

  constructor(guard: Guard, open = openDirectory) {
    this.#guard = guard;
    this.#open = open;
  }

  get root() { return this.#listing?.selected?.root; }

  view(): GitView | undefined {
    const data = this.#listing, state = this.#state;
    if (!data || !state || this.#closed) return;
    const review = this.#review;
    const entries = [...data.choices];
    const selected = entries.find(([, repo]) => data.selected && sameRepo(data.selected, repo))?.[0];
    return {
      seq: this.#seq, scope: this.#scope, waiting: !!this.#job && this.#interactive,
      directory: data.found.directory, folder: folderName(data.found.directory),
      choices: entries.map(([id, repo]) => ({ id, path: repo.root, label: folderName(repo.root) })),
      selected, head: data.head, linked: data.selected && data.selected.dir !== data.selected.common,
      branches: this.#menu && data.details ? [...data.branches].map(([id, b]) =>
        ({ id, name: b.name, occupied: b.occupied, unsafe: b.unsafe })) : undefined,
      blocked: this.#menu && selected ? blocked(state, data) : undefined,
      notice: this.#notice,
      review: review && { id: review.id, root: review.repo.root, from: review.from, to: review.target.name },
    };
  }

  sample(state: Live, action?: GitAction) {
    if (this.#closed) return;
    const prev = this.#state;
    this.#state = state;
    if (!prev || prev.generation !== state.generation || prev.cwd !== state.cwd ||
        JSON.stringify(prev.roots) !== JSON.stringify(state.roots)) {
      this.#version++;
      this.#scope = randomUUID();
      this.#listing = this.#review = this.#job = undefined;
      this.#menu = false;
      this.#notice = undefined;
      this.#next = 0;
      action = undefined;
    }
    if (this.#review && (this.#review.context !== JSON.stringify(state) || Date.now() >= this.#review.expires)) {
      this.#review = undefined;
      this.#notice = '确认已失效，请重新选择分支';
    }
    if (action && (!Number.isSafeInteger(action.seq) || action.seq <= this.#seq)) action = undefined;
    if (!state.cwd || this.#writing) return;
    const review = this.#review;
    if (action) {
      this.#seq = action.seq;
      this.#review = undefined;
      this.#notice = undefined;
      this.#menu = action.kind !== 'close' && action.kind !== 'open';
      if (!this.#menu) {
        this.#version++;
        this.#job = undefined;
        if (action.kind === 'close') return;
      }
    } else if (this.#job || review || Date.now() < this.#next) return;

    const version = ++this.#version;
    const current = () => !this.#closed && version === this.#version;
    this.#interactive = !!action;
    this.#job = this.#work(state, action, review, current)
      .catch(() => {
        if (!current()) return;
        this.#notice = action?.kind === 'open' ? '无法打开当前目录' : unavailable;
        if (this.#listing) {
          this.#listing.details = undefined;
          this.#listing.branches.clear();
        }
      })
      .finally(() => {
        if (!current()) return;
        this.#next = Date.now() + (this.#menu ? 10000 : 15000);
        this.#job = undefined;
      });
  }

  async #work(state: Live, action: GitAction | undefined, review: Review | undefined, current: () => boolean) {
    const prior = this.#listing;
    if (action?.kind === 'open') {
      if (prior && await this.#guard(action.seq) === true && current()) await this.#open(prior.found.directory);
      return;
    }
    const choice = action?.kind === 'choose' && action.id ? prior?.choices.get(action.id) : undefined;
    const listing = await readListing(state, prior, choice, this.#menu);
    if (!current()) return;
    this.#listing = listing;
    if (!action || (action.kind !== 'prepare' && action.kind !== 'confirm')) return;
    const repo = listing.selected, info = listing.details, old = prior?.details;
    const context = JSON.stringify(state);
    const valid = () => current() && context === JSON.stringify(this.#state);
    this.#notice = changed;
    if (!repo || !info || !old || !prior?.selected || !sameRepo(repo, prior.selected) ||
        !sameSet(prior.found, listing.found) || info.oid !== old.oid || info.head !== old.head || !valid()) return;
    const reason = blocked(state, listing);
    if (reason) { this.#notice = undefined; return; }
    const confirm = action.kind === 'confirm';
    if (confirm && (!review || review.id !== action.id || review.context !== context ||
        !sameRepo(review.repo, repo) || review.oid !== info.oid || review.from !== info.head)) return;
    const pending = confirm ? review?.target : prior.branches.get(action.id ?? '');
    const target = info.branches.find(b => b.name === pending?.name);
    if (!target || target.oid !== pending?.oid || target.unsafe || target.name === info.head) return;
    if (target.occupied) { this.#notice = '目标分支已被其他工作树占用'; return; }
    const key = process.platform === 'win32' ? repo.common.toLowerCase() : repo.common;
    if (switching.has(key)) { this.#notice = '另一窗口正在切换分支'; return; }
    const allowed = await this.#guard(action.seq, repo.root, state.desktopEpoch);
    if (!valid()) return;
    if (allowed !== true) {
      if (typeof allowed === 'string') this.#notice = allowed;
      return;
    }
    if (!confirm) {
      this.#notice = undefined;
      this.#review = { id: randomUUID(), repo, from: info.head, oid: info.oid, target, context, expires: Date.now() + 45000 };
      return;
    }
    if (!review || Date.now() >= review.expires || switching.has(key)) return;
    switching.add(key);
    try {
      this.#writing = switchBranch(repo, target);
      await this.#writing;
      if (current()) this.#notice = '已切换到 ' + target.name;
    } catch {
      if (current()) this.#notice = '未能确认切换成功，请检查当前分支及工作区';
    } finally {
      switching.delete(key);
      this.#writing = undefined;
    }
    if (!current()) return;
    const after = await readListing(state, listing, undefined, true);
    if (current()) this.#listing = after;
  }

  async settled() { await this.#job; }

  async stop() {
    this.#closed = true;
    this.#review = undefined;
    await this.#writing?.catch(() => {});
  }
}
