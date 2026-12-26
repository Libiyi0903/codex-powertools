import type { MaintenanceAction, MaintenanceView } from '../../contracts/maintenance.ts';
import { UpdateCenter, updaterVersion } from './center.ts';
import { workerProject } from './local-release-store.ts';
import { watchBranch } from './watch-branch.ts';
import { readPreferences } from './preferences.ts';
import type { ActivityMonitor } from './idle-update.ts';

// A hot replacement creates a new worker, but the connected host keeps its
// original module graph. Keep each offer and its confirmation in one center.
export function workerMaintenance(entry: string, home: string | undefined,
    forward: (action: MaintenanceAction) => void, probe?: () => ActivityMonitor) {
  const root = home === undefined ? workerProject(entry) : undefined;
  let center: UpdateCenter | undefined;
  let local = false, probeOnly = false;
  let view: MaintenanceView | undefined;
  return {
    receive(settings?: MaintenanceView) {
      local = probeOnly = false;
      view = settings;
      // A returning source worker sees the previous package until both
      // handover probes pass. Reconsider eligibility on the following tick.
      if (!root || !settings?.local || settings.source !== 'source' ||
          (settings.updaterVersion ?? 1) >= updaterVersion) {
        center?.paused();
        return;
      }
      // V3 lacks the diagnostic. V4 and V5 retain their startup copy of the Dot
      // observer after a source hot swap. Replace only the one-shot probe,
      // never its eligibility gate, scheduled checks, offers or installer.
      if (settings.updaterVersion === 3 || settings.updaterVersion === 4 || settings.updaterVersion === 5) {
        if (settings.updaterVersion >= 4 &&
            (!settings.activityCheck || settings.activityCheck.state === 'checking')) {
          center?.paused();
          return;
        }
        view = { ...settings, activityCheck: undefined };
        const prefs = settings.preferences;
        if (probe && prefs?.enabled && prefs.autoCheckUpdates &&
            settings.phase !== 'pending' && settings.phase !== 'applying' && settings.phase !== 'checking') {
          center ??= new UpdateCenter(root, undefined, { probe });
          try {
            const current = center.view();
            if (current.activityCheck && current.preferences?.revision === prefs.revision) {
              probeOnly = true;
              view = { ...settings, activityCheck: current.activityCheck };
              return;
            }
          } catch { /* Leave the diagnostic disabled if its state is unreadable. */ }
        }
        center?.paused();
        return;
      }
      if (!settings.eligible || settings.phase === 'pending' || settings.phase === 'applying') {
        if (settings.phase === 'pending' || settings.phase === 'applying') center?.paused();
        // A branch change must not wake a disabled desktop on an older host.
        if (!readPreferences(root).value.enabled || (center && !settings.eligible && settings.phase!=='pending' && settings.phase!=='applying')) {
          center ??= new UpdateCenter(root, undefined, { probe });
          local = true;
          view = center.view();
        }
        return;
      }
      if (!center) {
        if (!watchBranch(root)) return;
        center = new UpdateCenter(root, undefined, { probe });
      }
      local = true;
      void center.pulse();
      try { view = center.view(); }
      catch { view = undefined; } // Keep the desktop connected if the installation state is unreadable.
    },
    view: () => view,
    synced(windows:number, settingsOnly?:number, reconnecting?:number, switching?:number) {
      if(local || probeOnly)center?.synced(windows,settingsOnly,reconnecting,switching);
    },
    dispatch(action: MaintenanceAction) {
      if (action.startsWith('pt:activity') && action !== 'pt:activity') return;
      if (action === 'pt:activity' && (!view?.activityCheck || view.activityCheck.state === 'checking')) return;
      if (probeOnly && action !== 'pt:activity') center?.paused();
      if (center && (local || (probeOnly && action === 'pt:activity'))) void center.act(action).catch(() => {});
      else forward(action);
    },
    async close() {
      const previous = center;
      center = view = undefined;
      local = probeOnly = false;
      await previous?.close();
    },
  };
}
