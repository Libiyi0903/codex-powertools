import { extensionTasksBridge } from './extension-tasks-bridge.ts';
import { createDom } from '../../frontend/shell/dom.ts';
import { dashboardControls } from '../../frontend/shell/dashboard-controls.ts';
import { segmentedControl } from '../../frontend/shell/segmented-control.ts';
import { mountRadar } from '../../frontend/reset-radar/radar-panel.ts';
import { createRadarLinks } from '../../frontend/reset-radar/radar-links.ts';
import { metricsStyle, metricsTemplate, gitStyle, dashboardStyle } from './desktop-ui-assets.ts';
import { installBridge } from '../../frontend/shell/desktop-renderer.ts';
import { watchDesktopQuota } from '../../frontend/quota/desktop-quota-observer.ts';
import { watchDesktopTask } from '../../frontend/shell/desktop-task-observer.ts';
import type { TaskReading } from '../../contracts/desktop-task.ts';
import { observeUsageCache } from '../../frontend/quota/desktop-usage-cache-observer.ts';
import { mountMetrics } from '../../frontend/metrics/metrics-panel.ts';
import { overlapsNative, positionMetrics } from '../../frontend/shell/composer-toolbar-placement.ts';
import { createQuotaUI } from '../../frontend/quota/quota-panel.ts';
import { describeQuota } from '../../frontend/quota/quota-display.ts';
import { mountGit } from '../../frontend/git/branch-menu.ts';
import { mountNavigation } from '../../frontend/shell/sidebar-navigation.ts';
import { attachPanelWorkspace } from './panel-workspace.ts';
import { mountChatPort } from '../../frontend/shell/chat-port.ts';
import { mountSessionHandoff } from '../../frontend/session-handoff/panel.ts';
import { sessionHandoffFactorySource } from '../../backend/session-handoff/session.ts';
import { mountTaskCenter } from '../../frontend/task-center/index.ts';
import { mountDashboard } from '../../frontend/shell/dashboard.ts';
import { mountSettings } from '../../frontend/shell/settings.ts';
import { mountOverview } from '../../frontend/overview/usage-overview.ts';
import { createUsageBreakdown } from '../../frontend/overview/usage-breakdown.ts';
import type { Reading, RenderResult, SettingsReceipt } from '../../contracts/desktop-bridge.ts';
import type { RadarView } from '../../contracts/reset-radar.ts';
import type { Rpc } from './desktop-requests.ts';

import type { Desktop } from '../../contracts/desktop-bridge.ts';

type Target = { type: string; url: string; targetId: string };
type FrameTree = { frameTree: { frame: { id: string; url: string } } };
type Evaluation<T> = { result?: { value?: T }; exceptionDetails?: unknown };

const ISOLATED_WORLD = 'CodexPowertools.DesktopBridge';
const BRIDGE_HANDLE = 'globalThis.__codexPowertoolsBridge';

// Both the offline fixture and the isolated desktop world execute this exact
// installation in one JS task. No account or network lookup in the installer.
export function bridgeScript(leaseMs: number, bindingSalt?: string, publicRadar?: RadarView, settingsOnly = false) {
  const args = [leaseMs, mountMetrics, positionMetrics, metricsStyle, createQuotaUI, describeQuota,
    mountGit, gitStyle, overlapsNative, watchDesktopQuota, bindingSalt, mountNavigation, mountDashboard,
    dashboardStyle, publicRadar, mountOverview, watchDesktopTask, metricsTemplate, settingsOnly];
  const helpers = [createDom, dashboardControls, segmentedControl, createRadarLinks, mountRadar, mountSettings, createUsageBreakdown,
    mountTaskCenter, mountChatPort, mountSessionHandoff]
    .map(fn => fn.toString()).join('\n') + '\nconst createSessionHandoff = ' + sessionHandoffFactorySource() + ';';
  return '(() => {\n' + helpers + '\nreturn (' + installBridge.toString() + ')(' + args.map(value =>
    typeof value === 'function' ? value.toString() : JSON.stringify(value) ?? 'undefined').join(',') + '); })();true';
}

// The isolated world disappears on document navigation. The supervisor
// discards that page binding and rechecks the new document before attaching.
export function desktop(rpc: Rpc, leaseMs = 8000, changed?: () => void, bindingSalt?: string,
    initialRadar?: () => RadarView | undefined, tasksEnabled?: () => boolean): Desktop & {
      verifyMounts<T>(poll: () => Promise<T>): Promise<{ summary: T; mounted: string[] }>;
    } {
  // Reuse the worker's page samples. Do not attach another session or collect
  // conversation identities to verify an automatic handover.
  let mounted: Set<string> | undefined;
  return {
    async verifyMounts(poll) {
      mounted = new Set();
      try { return { summary: await poll(), mounted: [...mounted] }; }
      finally { mounted = undefined; }
    },
    async list() {
      const { targetInfos } = await rpc<{ targetInfos: Target[] }>('Target.getTargets');
      return targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app:')).map(t => t.targetId);
    },
    async attach(targetId, settingsOnly = false) {
      const { sessionId } = await rpc<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const detach = () => rpc('Target.detachFromTarget', { sessionId }).catch(() => {});
      try {
        const { frameTree: { frame } } = await rpc<FrameTree>('Page.getFrameTree', {}, sessionId);
        if (!frame.url.startsWith('app:')) throw new Error('Not a local application page');
        const { executionContextId } = await rpc<{ executionContextId: number }>('Page.createIsolatedWorld', {
          frameId: frame.id, worldName: ISOLATED_WORLD,
        }, sessionId);
        if (!Number.isSafeInteger(executionContextId)) throw new Error('No isolated world');
        async function evaluate<T>(expression: string, awaitPromise = false): Promise<T> {
          const answer = await rpc<Evaluation<T>>('Runtime.evaluate', {
            contextId: executionContextId, expression, returnByValue: true, silent: true, awaitPromise,
          }, sessionId);
          if (answer.exceptionDetails || answer.result?.value === undefined) throw new Error('Page changed');
          return answer.result.value;
        }
        await evaluate(bridgeScript(leaseMs, bindingSalt, settingsOnly ? undefined : initialRadar?.(), settingsOnly));
        // Only the main desktop page owns a router. The listener lives on
        // this install's host and becomes unreachable when it is removed.
        if (new URL(frame.url).pathname === '/index.html') {
          await rpc('Runtime.evaluate', { expression: '(' + attachPanelWorkspace.toString() + ')();true',
            returnByValue: true, silent: true }, sessionId).catch(() => {});
        }
        const bridge = BRIDGE_HANDLE;
        const tasks = extensionTasksBridge(rpc, sessionId, bindingSalt, leaseMs);
        // The app owns this QueryClient. Keep its read-only subscription
        // scoped to the current document and separate from the UI world.
        let handle: string | undefined;
        async function startUsage() {
          if (!bindingSalt || handle) return;
          const expression = '(' + observeUsageCache.toString() + ')(' + JSON.stringify(bindingSalt) + ',' + leaseMs + ')';
          const observer = await rpc<{ result?: { objectId?: string } }>('Runtime.evaluate',
            { expression, returnByValue: false, silent: true }, sessionId).catch(() => undefined);
          handle = observer?.result?.objectId;
        }
        async function stopUsage() {
          if (!handle) return;
          const reply = await rpc<{ exceptionDetails?: unknown }>('Runtime.callFunctionOn', { objectId: handle,
            silent: true, functionDeclaration: 'function(){this.dispose()}' }, sessionId);
          if (reply.exceptionDetails) throw new Error('Usage subscription is still active');
          await rpc('Runtime.releaseObject', { objectId: handle }, sessionId).catch(() => {});
          handle = undefined;
        }
        if (!settingsOnly) await startUsage();
        async function usage() {
          if (!handle) return;
          const reply = await rpc<Evaluation<Pick<Reading, 'usageCache' | 'cacheOwner' | 'cacheSubscribed' | 'cacheWait'>>>('Runtime.callFunctionOn', {
            objectId: handle,
            functionDeclaration: `async function(){
              const usageCache = await this.read() ?? undefined;
              return {usageCache,cacheOwner:usageCache ? undefined : this.owner,cacheSubscribed:this.subscribed,cacheWait:this.waiting};
            }`,
            awaitPromise: true, returnByValue: true, silent: true,
          }, sessionId).catch(() => undefined);
          return reply?.result?.value ?? undefined;
        }
        let disposed = false, listening = false;
        async function listen() {
          listening = true;
          try {
            while (!disposed && changed && !settingsOnly) {
              const dirty = await evaluate<boolean>(bridge + '.waitForChange()', true);
              if (!disposed && !settingsOnly && dirty) changed();
            }
          } catch {
            // Background windows can suspend timers. Retry on the next
            // regular sample without detaching a healthy page.
          } finally { listening = false; }
        }
        return {
          async settingsOnly(only, view) {
            const receipts = mounted;
            receipts?.delete(targetId);
            if (only) {
              settingsOnly = true;
              await tasks.stop();
              await stopUsage();
            }
            const receipt = await evaluate<SettingsReceipt>(
              bridge + '.settingsOnly(...' + JSON.stringify([only, view]) + ')');
            if (!only && receipt.available === true) {
              await startUsage();
              settingsOnly = false;
            }
            if (!disposed && receipt.available === true) receipts?.add(targetId);
            return receipt;
          },
          async sample() {
            const receipts = mounted;
            receipts?.delete(targetId);
            if (settingsOnly) throw new Error('Desktop enhancements disabled');
            if (changed && !listening && !disposed) void listen();
            const expression = bridge + (receipts ? '.sample(true)' : '.sample()');
            const [reading, cache, batch] = await Promise.all([
              evaluate<Reading & { settingsAvailable?: boolean }>(expression), usage(),
              tasks.read(!!tasksEnabled?.()),
            ]);
            if (!disposed && batch && tasksEnabled?.()) reading.extensionTasks = batch;
            if (!disposed && reading.settingsAvailable === true) receipts?.add(targetId);
            return cache && !disposed ? { ...reading, ...cache } : reading;
          },
          focusTask: async (...args) => {
            const focused = await evaluate<boolean>(bridge + '.focusTask(...' + JSON.stringify(args) + ')');
            if (!focused) return false;
            return rpc('Page.bringToFront', {}, sessionId).then(() => true, () => false);
          },
          taskStatus: (...args) => evaluate<TaskReading | null>(bridge + '.taskStatus(...' + JSON.stringify(args) + ')'),
          validGit(threadId, revision, seq, taskEpoch, historyVerified) {
            // JSON turns undefined array entries into null, which would require
            // a branch-menu task check even for a folder click.
            const args = taskEpoch === undefined ? [threadId, revision, seq] :
              [threadId, revision, seq, taskEpoch, ...(historyVerified ? [true] : [])];
            return evaluate<boolean>(bridge + '.validGit(...' + JSON.stringify(args) + ')');
          },
          present: next => evaluate<RenderResult>(bridge + '.present(' + JSON.stringify(next) + ')'),
          async dispose() {
            disposed = true;
            mounted?.delete(targetId);
            await tasks.dispose();
            await stopUsage().catch(() => {});
            try { await evaluate(bridge + '?.dispose();true'); }
            catch { /* Gone or reloaded. The lease handles a lost connection. */ }
            await detach();
          },
        };
      } catch (error) {
        await detach();
        throw error;
      }
    },
  };
}
