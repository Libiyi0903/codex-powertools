import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { healthConnection, inheritedDesktopPipe, sameBrowser } from '../../scripts/launchers/linux-private-pipe.ts';
import { exercise } from './desktop-lifecycle.ts';

export async function checkLifecycle(pipe: DesktopPipe, pid: number) {
  const health = healthConnection(pipe);
  let stage = 'protocol';
  try {
    await health.rpc('Browser.getVersion');
    stage = 'identity';
    if (!await sameBrowser(pipe, pid)) return stage;
    stage = 'workers';
    await exercise(health);
    health.close();
    stage = 'recheck';
    if (!await sameBrowser(pipe, pid)) return stage;
    return 'complete';
  } catch { return stage; }
  finally { health.close(); }
}

if (import.meta.main) {
  let status = 'transport';
  let pipe: DesktopPipe | undefined;
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3 || !args.every(s => /^[1-9]\d{0,8}$/.test(s))) throw new Error();
    pipe = inheritedDesktopPipe(Number(args[0]), Number(args[1]));
    status = await checkLifecycle(pipe, Number(args[2]));
  } catch { /* Only the fixed phase goes back to the launcher. */ }
  finally { pipe?.close(); }
  process.stdout.write(status + '\n');
  process.exitCode = status === 'complete' ? 0 : 1;
}
