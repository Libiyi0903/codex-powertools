import { installBridge } from './renderer.ts';
import { watchDesktopQuota } from './desktop-quota.ts';
import { watchDesktopTask } from './desktop-task.ts';
import type { TaskReading } from './desktop-task.ts';
import { observeUsageCache } from './usage-cache.ts';
import { mountMetrics } from './metrics-ui.ts';
import { metricsStyle } from './metrics-style.ts';
import { overlapsNative, positionMetrics } from './placement.ts';
import { createQuotaUI } from './quota-ui.ts';
import { describeQuota } from './quota-display.ts';
import { mountGit } from './git-ui.ts';
import { gitStyle } from './git-style.ts';
import { mountNavigation } from './powertools-navigation.ts';
import { mountTracker } from './powertools-ui.ts';
import { trackerStyle } from './powertools-style.ts';
import { mountOverview } from './powertools-overview.ts';
import type { Presentation, Reading, RenderResult } from './renderer.ts';
import type { RadarView } from './reset-radar.ts';
import type { Rpc } from './transport.ts';

export type Page = {
  sample: () => Promise<Reading>;
  taskStatus?: (threadId: string, revision: number) => Promise<TaskReading | null>;
  validGit?: (threadId: string, revision: number, seq: number, taskEpoch?: number) => Promise<boolean>;
  present: (next: Presentation) => Promise<RenderResult>;
  dispose: () => Promise<void>;
};
export type Desktop = {
  list: () => Promise<string[]>;
  attach: (id: string) => Promise<Page>;
};

type Target = { type: string; url: string; targetId: string };
type FrameTree = { frameTree: { frame: { id: string; url: string } } };
type Evaluation<T> = { result?: { value?: T }; exceptionDetails?: unknown };

// Both the offline fixture and the isolated desktop world execute this exact
// installation in one JS task. No account or network lookup in the installer.
export function bridgeScript(leaseMs: number, bindingSalt?: string, publicRadar?: RadarView) {
  const args = [leaseMs, mountMetrics, positionMetrics, metricsStyle, createQuotaUI, describeQuota,
    mountGit, gitStyle, overlapsNative, watchDesktopQuota, bindingSalt, mountNavigation, mountTracker,
    trackerStyle, publicRadar, mountOverview, watchDesktopTask];
  return '(' + installBridge.toString() + ')(' + args.map(value =>
    typeof value === 'function' ? value.toString() : JSON.stringify(value) ?? 'undefined').join(',') + ');true';
}

// The isolated world disappears on document navigation. The supervisor
// discards that page binding and rechecks the new document before attaching.
export function desktop(rpc: Rpc, leaseMs = 8000, changed?: () => void, bindingSalt?: string,
    initialRadar?: () => RadarView | undefined): Desktop {
  return {
    async list() {
      const { targetInfos } = await rpc<{ targetInfos: Target[] }>('Target.getTargets');
      return targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app:')).map(t => t.targetId);
    },
    async attach(targetId) {
      const { sessionId } = await rpc<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const detach = () => rpc('Target.detachFromTarget', { sessionId }).catch(() => {});
      try {
        const { frameTree: { frame } } = await rpc<FrameTree>('Page.getFrameTree', {}, sessionId);
        if (!frame.url.startsWith('app:')) throw new Error('Not a local application page');
        const { executionContextId } = await rpc<{ executionContextId: number }>('Page.createIsolatedWorld', {
          frameId: frame.id, worldName: 'CodexPowertools.P1',
        }, sessionId);
        if (!Number.isSafeInteger(executionContextId)) throw new Error('No isolated world');
        async function evaluate<T>(expression: string, awaitPromise = false): Promise<T> {
          const answer = await rpc<Evaluation<T>>('Runtime.evaluate', {
            contextId: executionContextId, expression, returnByValue: true, silent: true, awaitPromise,
          }, sessionId);
          if (answer.exceptionDetails || answer.result?.value === undefined) throw new Error('Page changed');
          return answer.result.value;
        }
        await evaluate(bridgeScript(leaseMs, bindingSalt, initialRadar?.()));
        const bridge = 'globalThis.__codexPowertoolsP1';
        // The app owns this QueryClient. Keep its read-only subscription
        // scoped to the current document and separate from the UI world.
        let handle: string | undefined;
        if (bindingSalt) {
          const expression = '(' + observeUsageCache.toString() + ')(' + JSON.stringify(bindingSalt) + ',' + leaseMs + ')';
          const observer = await rpc<{ result?: { objectId?: string } }>('Runtime.evaluate',
            { expression, returnByValue: false, silent: true }, sessionId).catch(() => undefined);
          handle = observer?.result?.objectId;
        }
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
            while (!disposed && changed) {
              const dirty = await evaluate<boolean>(bridge + '.waitForChange()', true);
              if (!disposed && dirty) changed();
            }
          } catch {
            // Background windows can suspend timers. Retry on the next
            // regular sample without detaching a healthy page.
          } finally { listening = false; }
        }
        return {
          async sample() {
            if (changed && !listening && !disposed) void listen();
            const [reading, cache] = await Promise.all([evaluate<Reading>(bridge + '.sample()'), usage()]);
            return cache && !disposed ? { ...reading, ...cache } : reading;
          },
          taskStatus: (...args) => evaluate<TaskReading | null>(bridge + '.taskStatus(...' + JSON.stringify(args) + ')'),
          validGit: (...args) => evaluate<boolean>(bridge + '.validGit(...' + JSON.stringify(args) + ')'),
          present: next => evaluate<RenderResult>(bridge + '.present(' + JSON.stringify(next) + ')'),
          async dispose() {
            disposed = true;
            if (handle) {
              await rpc('Runtime.callFunctionOn', { objectId: handle, silent: true,
                functionDeclaration: 'function(){this.dispose()}' }, sessionId).catch(() => {});
              await rpc('Runtime.releaseObject', { objectId: handle }, sessionId).catch(() => {});
              handle = undefined;
            }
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
