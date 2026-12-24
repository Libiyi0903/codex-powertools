import type { MaintenanceAction, MaintenanceView } from '../../contracts/maintenance.ts';
import { UpdateCenter, updaterVersion } from './center.ts';
import { workerProject } from './local-release-store.ts';
import { watchBranch } from './watch-branch.ts';

// A hot replacement creates a new worker, but the connected host keeps its
// original module graph. Keep each offer and its confirmation in one center.
export function workerMaintenance(entry: string, home: string | undefined,
    forward: (action: MaintenanceAction) => void) {
  const root = home === undefined ? workerProject(entry) : undefined;
  let center: UpdateCenter | undefined;
  let local = false;
  let view: MaintenanceView | undefined;
  return {
    receive(settings?: MaintenanceView) {
      local = false;
      view = settings;
      // A returning source worker sees the previous package until both
      // handover probes pass. Reconsider eligibility on the following tick.
      if (!root || !settings?.local || !settings.eligible || settings.source !== 'source' ||
          (settings.updaterVersion ?? 1) >= updaterVersion || settings.phase === 'pending' || settings.phase === 'applying') return;
      if (!center) {
        if (!watchBranch(root)) return;
        center = new UpdateCenter(root);
        void center.check('auto').catch(() => {});
      }
      local = true;
      try { view = center.view(); }
      catch { view = undefined; } // Keep the desktop connected if the installation state is unreadable.
    },
    view: () => view,
    dispatch(action: MaintenanceAction) {
      if (local && center) void center.act(action).catch(() => {});
      else forward(action);
    },
    async close() {
      const previous = center;
      center = view = undefined;
      local = false;
      await previous?.close();
    },
  };
}
