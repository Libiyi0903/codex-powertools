import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { workerProject } from '../backend/maintenance/local-release-store.ts';
import { ExtensionPreferences } from '../backend/enhancements/preferences.ts';
import { Companion } from '../backend/session/session-binding-controller.ts';
import { DesktopSession } from '../backend/session/desktop-session.ts';
import { desktop } from '../adapters/desktop/desktop-page-bridge.ts';
import { desktopActivity } from '../adapters/desktop/desktop-activity.ts';
import { codexHome, resolveThread, verifyCompletedTurn, verifyWorkspaceIndex } from '../adapters/local-session/thread-index.ts';
import { QuotaService } from '../backend/quota/quota-controller.ts';
import { createQuotaSource, createUsageReader } from '../adapters/app-server/account-source.ts';
import { connect } from '../adapters/desktop/desktop-debug-transport.ts';
import { pipeClient } from '../adapters/desktop/worker-pipe-client.ts';
import { localSource } from '../backend/overview/local-usage-controller.ts';
import { ResetRadar } from '../backend/reset-radar/radar-controller.ts';
import { radarCache } from '../adapters/reset-radar/radar-cache.ts';
import { workerMaintenance } from '../backend/maintenance/bridge.ts';

// All imports of a release live in this worker. A new worker gets a fresh
// module graph, including dependencies, without reloading the client page.
const parent = parentPort;
if (!parent) throw new Error('Worker entry only');
// Only isolated desktop tests have both a temporary home and a pinned browser endpoint.
if (!workerData.channel && (!workerData.home || !workerData.expectedPath)) throw new Error('Private pipe required');
const link = workerData.channel ? pipeClient(workerData.channel) : await connect(workerData.port, workerData.expectedPath);
let radar: ResetRadar | undefined;
const changed = () => running.requestTick();
const bindingSalt = randomUUID();
// The Ubuntu launcher installs immutable releases. Keep preferences and the
// public cache in its private state directory, separate from the login profile.
const linuxState = process.platform === 'linux' && workerData.channel && !workerData.home
  ? process.env.POWERTOOLS_LINUX_STATE : undefined;
const extensionRoot = workerData.home ?? linuxState ?? workerProject(import.meta.url);
const preferences = new ExtensionPreferences(extensionRoot);
const pages = desktop(link.rpc, 8000, changed, bindingSalt, () => radar?.initialView(), () => preferences.state.flags.tasks);
// Isolated test homes have neither a public cache nor a network radar.
const publicCache = linuxState ? join(linuxState, 'public-radar.json') : new URL('../../public-radar.json', import.meta.url);
link.signal.addEventListener('abort', () => parent.postMessage({ disconnected: true }));

const maintenance = workerMaintenance(import.meta.url, workerData.home,
  action => parent.postMessage({ maintenance: action }), () => desktopActivity(link));
const running = new DesktopSession(pages, maintenance, () => {
  const home = workerData.home ?? codexHome();
  radar = workerData.home ? undefined : new ResetRadar({
    onChange: changed, cache: radarCache(publicCache),
  });
  return new Companion(pages, id => resolveThread(id, home),
    new QuotaService(createQuotaSource(home, !!workerData.home, bindingSalt), Date.now, changed),
    radar, createUsageReader(home, !!workerData.home, bindingSalt), localSource(home, bindingSalt),
    workerData.home ? undefined : workspace => verifyWorkspaceIndex(workspace, home),
    workerData.home ? undefined : (workspace, turn, bytes) => verifyCompletedTurn(workspace, turn, bytes, home),
    maintenance, { salt: bindingSalt, preferences, home, root: extensionRoot });
});
parent.on('message', async ({ id, op, settings, verifyMounts }) => {
  try {
    if (op === 'prepare') {
      // Probe the connection before handing over the old UI.
      await pages.list();
      parent.postMessage({ id, ok: true, supportsSettingsOnly: true });
      return;
    } else if (op === 'tick') {
      maintenance.receive(settings);
      const result = verifyMounts ? await pages.verifyMounts(() => running.poll()) : { summary: await running.poll() };
      const { summary } = result;
      maintenance.synced(summary.windows, summary.settingsOnly,
        summary.counts.reconnecting || summary.split?.reconnecting,
        summary.counts.switching || summary.split?.switching);
      if (summary.settingsOnly !== undefined) radar = undefined;
      // The host persists summary. Target identities belong only to this
      // transient handover reply and must never be included in that object.
      parent.postMessage({ id, ok: true, ...result });
      return;
    } else if (op === 'pause') {
      try { await running.stop(); }
      finally {
        radar = undefined;
        await maintenance.close();
      }
    } else {
      throw new Error('Invalid request');
    }
    parent.postMessage({ id, ok: true });
  } catch {
    parent.postMessage({ id, ok: false });
  }
});
