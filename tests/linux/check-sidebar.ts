import { setTimeout as wait } from 'node:timers/promises';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { homeFrame, singleHome } from '../../scripts/launchers/linux-home.ts';
import { healthConnection, inheritedDesktopPipe, sameBrowser } from '../../scripts/launchers/linux-private-pipe.ts';
import { sidebarScript } from './sidebar-surface.ts';

const reasons = new Set(['route', 'existing', 'hidden', 'login', 'overlay', 'history', 'attachment',
  'right-pane', 'composer', 'draft', 'covered', 'changed', 'missing', 'duplicate', 'obscured', 'unavailable',
  'panel-size', 'panel-text', 'panel-action']);
const inspect = 'globalThis.__ptRobotSidebar?.status()';
const remove = 'globalThis.__ptRobotSidebar?.dispose()';
const empty = () => ({ stage: 'transport', mounted: false, opened: false, acknowledged: false,
  returned: false, removed: false, detached: false, retried: false });

// No worker or caller can choose the page, world, expression or interaction.
// Keep the original profile and browser handles in the attending parent.
export async function checkSidebar(pipe: DesktopPipe, pid: number) {
  const report = empty();
  const health = healthConnection(pipe);
  let session: string | undefined;
  async function inventory() {
    if (!await sameBrowser(pipe, pid)) throw new Error();
    const targets = await pipe.rpc<{ targetInfos: Parameters<typeof singleHome>[0] }>('Target.getTargets');
    return singleHome(targets.targetInfos);
  }
  try {
    report.stage = 'protocol';
    await health.rpc('Browser.getVersion');
    report.stage = 'target';
    const page = await inventory();
    report.stage = 'attach';
    const connection = await pipe.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: page.id, flatten: true });
    if (typeof connection.sessionId !== 'string' || !connection.sessionId) throw new Error();
    session = connection.sessionId;
    async function frame() {
      const current = await inventory();
      if (current.id !== page.id || current.url !== page.url) throw new Error();
      type Tree = { frameTree: { frame: Parameters<typeof homeFrame>[1] } };
      const tree = await pipe.rpc<Tree>('Page.getFrameTree', {}, session);
      return homeFrame(page, tree.frameTree.frame);
    }
    report.stage = 'frame';
    const initial = await frame();
    report.stage = 'world';
    const world = await pipe.rpc<{ executionContextId: number }>('Page.createIsolatedWorld',
      { frameId: initial.frame, worldName: 'RobotP3Sidebar' }, session);
    const contextId = world.executionContextId;
    if (!Number.isSafeInteger(contextId) || contextId < 1) throw new Error();
    async function evaluate(expression: string) {
      const now = await frame();
      if (now.frame !== initial.frame || now.loader !== initial.loader) throw new Error();
      const reply = await pipe.rpc<{ result: { value: unknown }; exceptionDetails?: unknown }>(
        'Runtime.evaluate', { expression, contextId, returnByValue: true, silent: true, awaitPromise: true }, session);
      if (reply.exceptionDetails) throw new Error();
      return reply.result.value;
    }
    function refused(value: unknown) {
      report.stage = typeof value === 'string' && reasons.has(value) ? value : 'unavailable';
    }
    report.stage = 'surface';
    try {
      const result = await evaluate(sidebarScript());
      if (result !== 'ready') {
        refused(result);
      } else {
        report.mounted = true;
        report.stage = 'timeout';
        const end = performance.now() + 60000;
        let active = false;
        while (performance.now() < end) {
          await wait(400, undefined, { signal: pipe.signal });
          const state = await evaluate(inspect);
          if (state === 'opened') {
            active = report.opened = true;
            report.stage = 'unconfirmed';
          } else if (state === 'retry') {
            active = false;
            report.retried = true;
            report.stage = 'early-close';
          } else if (state === 'opening') {
            active = false;
            report.stage = 'unconfirmed';
          } else if (state === 'confirmed' && active) {
            report.acknowledged = true;
            report.returned = true;
            report.stage = 'remove';
            break;
          } else if (state === undefined) {
            report.stage = 'interrupted';
            break;
          } else if (state !== 'ready' || report.opened || report.retried) {
            refused(state);
            break;
          }
        }
      }
    } finally {
      // Never chase a replacement page. The installed test also has a local expiry.
      if (report.mounted) report.removed = await evaluate(remove) === true;
    }
    if (report.returned && report.removed) report.stage = 'detach';
  } catch { /* Only the fixed stage is reported. */ }
  finally {
    health.close();
    if (session) {
      try {
        await pipe.rpc('Target.detachFromTarget', { sessionId: session });
        report.detached = true;
        if (report.stage === 'detach') report.stage = 'complete';
      } catch { /* Keep the earlier failure. */ }
    }
  }
  return report;
}

if (import.meta.main) {
  let report = empty();
  let pipe: DesktopPipe | undefined;
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3 || !args.every(s => /^[1-9]\d{0,8}$/.test(s))) throw new Error();
    pipe = inheritedDesktopPipe(Number(args[0]), Number(args[1]));
    report = await checkSidebar(pipe, Number(args[2]));
  } catch { /* Never write raw errors to the shared report. */ }
  finally { pipe?.close(); }
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = report.stage === 'complete' ? 0 : 1;
}
