import type { GitView } from '../../contracts/git.ts';
import { folderName, sameRepo } from '../../adapters/git/git-command.ts';
import { blocked } from './git-model.ts';
import type { Listing, Live, Review } from './git-model.ts';

type Display = { seq: number; scope: string; waiting: boolean; menu: boolean; notice?: string; review?: Review };

export function gitView(data: Listing, state: Live, display: Display): GitView {
  const { seq, scope, waiting, menu, notice, review } = display;
      const entries = [...data.choices];
    const selected = entries.find(([, repo]) => data.selected && sameRepo(data.selected, repo))?.[0];
    return {
      seq: seq, scope: scope, waiting: waiting,
      directory: data.found.directory, folder: folderName(data.found.directory),
      choices: entries.map(([id, repo]) => ({ id, path: repo.root, label: folderName(repo.root) })),
      selected, head: data.head, linked: data.selected && data.selected.dir !== data.selected.common,
      branches: menu && data.details ? [...data.branches].map(([id, b]) =>
        ({ id, name: b.name, occupied: b.occupied, unsafe: b.unsafe })) : undefined,
      blocked: menu && selected ? blocked(state, data) : undefined,
      notice: notice,
      review: review && { id: review.id, root: review.repo.root, from: review.from, to: review.target.name },
    };
}
