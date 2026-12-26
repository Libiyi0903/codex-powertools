import type { Rpc } from './desktop-requests.ts';
import { observeExtensionTasks, type ExtensionTaskBatch } from './extension-tasks.ts';

// Independent of the update monitor. Only the owning page session can use
// this handle. The page lease also expires if transport cleanup cannot run.
export function extensionTasksBridge(rpc: Rpc, session: string, salt: string | undefined, leaseMs: number) {
  let handle: string | undefined;
  let epoch = 0, disposed = false;
  let reading: Promise<ExtensionTaskBatch | null> | undefined;
  async function release(objectId: string) {
    await rpc('Runtime.callFunctionOn', { objectId, silent: true,
      functionDeclaration: 'function(){this.dispose()}' }, session).catch(() => {});
    await rpc('Runtime.releaseObject', { objectId }, session).catch(() => {});
  }
  async function stop() {
    epoch++;
    reading = undefined;
    const old = handle;
    handle = undefined;
    if (old) await release(old);
  }
  async function collect(run: number) {
    try {
      if (!handle) {
        const expression = '(' + observeExtensionTasks.toString() + ')(' + JSON.stringify(salt) + ',' + leaseMs + ')';
        const init = await rpc<{result?: {objectId?: string}; exceptionDetails?: unknown}>('Runtime.evaluate',
          { expression, returnByValue: false, silent: true }, session);
        const id = init.result?.objectId;
        if (!id) return null;
        if (run !== epoch || init.exceptionDetails) { await release(id); return null; }
        handle = id;
      }
      const result = await rpc<{result?: {value?: ExtensionTaskBatch | null | false}; exceptionDetails?: unknown}>(
        'Runtime.callFunctionOn', { objectId: handle, functionDeclaration: 'async function(){return this.disposed ? false : this.read()}',
          returnByValue: true, awaitPromise: true, silent: true }, session);
      if (run !== epoch) return null;
      if (result.exceptionDetails || result.result?.value === false || result.result?.value === undefined) { await stop(); return null; }
      return result.result.value;
    } catch {
      if (run === epoch) await stop();
      return null;
    }
  }
  async function read(enabled: boolean) {
    if (disposed || !salt || !enabled) { await stop(); return null; }
    const run = epoch;
    reading ??= collect(run).finally(() => { if (epoch === run) reading = undefined; });
    return reading;
  }
  return { read, stop, async dispose() { disposed = true; await stop(); } };
}
