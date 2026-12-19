import { installBridge } from './renderer.ts';
import { watchDesktopQuota } from './desktop-quota.ts';
import { mountMetrics } from './metrics-ui.ts';
import { metricsStyle } from './metrics-style.ts';
import { overlapsNative, positionMetrics } from './placement.ts';
import { createQuotaUI } from './quota-ui.ts';
import { describeQuota } from './quota-display.ts';
import { mountGit } from './git-ui.ts';
import { gitStyle } from './git-style.ts';
import type { Presentation, Reading, RenderResult } from './renderer.ts';
import type { Rpc } from './transport.ts';

export type Page = {
  sample: () => Promise<Reading>;
  validGit?: (threadId: string, revision: number, seq: number, requireIdle: boolean) => Promise<boolean>;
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

// The isolated world disappears on document navigation. The supervisor
// discards that page binding and rechecks the new document before attaching.
export function desktop(rpc: Rpc, leaseMs = 8000, changed?: () => void, bindingSalt?: string): Desktop {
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
        await evaluate('(' + installBridge.toString() + ')(' + leaseMs + ',' + mountMetrics.toString() +
          ',' + positionMetrics.toString() + ',' + JSON.stringify(metricsStyle) + ',' +
          createQuotaUI.toString() + ',' + describeQuota.toString() + ',' + mountGit.toString() + ',' +
          JSON.stringify(gitStyle) + ',' + overlapsNative.toString() + ',' +
          watchDesktopQuota.toString() + ',' + JSON.stringify(bindingSalt) + ');true');
        const bridge = 'globalThis.__codexPowertoolsP1';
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
          sample() {
            if (changed && !listening && !disposed) void listen();
            return evaluate<Reading>(bridge + '.sample()');
          },
          validGit: (...args) => evaluate<boolean>(bridge + '.validGit(...' + JSON.stringify(args) + ')'),
          present: next => evaluate<RenderResult>(bridge + '.present(' + JSON.stringify(next) + ')'),
          async dispose() {
            disposed = true;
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
