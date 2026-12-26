import { spawn } from 'node:child_process';
import { readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { desktopPipe } from './desktop-pipe.ts';
import type { DesktopPipe } from './desktop-pipe.ts';

function verifyDesktopPath(exe: string) {
  if (!isAbsolute(exe) || !/[\\/]OpenAI\.Codex_[\d.]+_[\w-]+__2p2nqsd0c76g0[\\/]app[\\/]ChatGPT\.exe$/i.test(exe)) {
    throw new Error('Unexpected desktop package');
  }
}

// Windows uses the package-scoped execution alias to supply the same identity
// as the pinned Store app. Launching the raw binary loses that identity.
export async function packageLauncher(exe: string) {
  verifyDesktopPath(exe);
  const local = process.env.LOCALAPPDATA;
  if (!local || !isAbsolute(local)) throw new Error('Local application data unavailable');
  const alias = join(local, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0', 'chatgpt-desktop.exe');
  // Re-read the AppExecLink on each launch. Never search PATH for a similarly
  // named program, or fall back to the unregistered binary after a Store update.
  const target = await readlink(alias);
  if (!isAbsolute(target) || target.toLowerCase() !== exe.toLowerCase()) throw new Error('Unexpected desktop alias');
  return alias;
}

export function desktopArguments(notificationTag?: string): string[] {
  const args = ['--remote-debugging-pipe'];
  if (notificationTag !== undefined) {
    if (typeof notificationTag !== 'string' || !/^[0-9]{1,20}$/.test(notificationTag)) {
      throw new Error('Invalid notification activation');
    }
    // Preserve the native click for the app's own navigation handler.
    args.push('type=click&tag=' + notificationTag);
  }
  return args;
}

export async function openDesktop(exe: string, isolatedRoot?: string, notificationTag?: string, hidden = false) {
  const launcher = await packageLauncher(exe);
  const args = desktopArguments(notificationTag);
  const env = { ...process.env };
  delete env.POWERTOOLS_VERIFIED_PORT;
  delete env.POWERTOOLS_CODEX_CLI;
  // Electron 客户端若继承 ELECTRON_RUN_AS_NODE 会被当作 Node 进程启动后立即退出。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  // A watcher enabled from a Codex terminal can outlive that original task.
  // Do not pass the old task's identity or IPC handles into a new desktop.
  for (const key of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_MCP_PARENT_PID', 'CODEX_MCP_PARENT_BINDING']) delete env[key];
  if (isolatedRoot) {
    const test = await realpath(isolatedRoot);
    if (!/^codex-powertools-pipe-test-[a-f0-9]{32}$/i.test(relative(await realpath(tmpdir()), test))) {
      throw new Error('Not an isolated test root');
    }
    args.unshift('--user-data-dir=' + join(test, 'profile'));
    env.CODEX_HOME = join(test, 'empty-home');
  }
  const child = spawn(launcher, args, {
    // Keep the Store alias as the executable for package identity. Owl also
    // uses argv[0] to name its default web profile and single-instance lock.
    // Match the registered Windows toast launch (ChatGPT.exe → web\Codex).
    argv0: exe,
    // The helper is hidden, but opening the desktop is an interactive action.
    windowsHide: !!isolatedRoot && hidden, shell: false, cwd: isolatedRoot ?? dirname(exe), env,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const input = child.stdio[3], output = child.stdio[4];
  if (!input || !output || !('write' in input) || !('read' in output)) throw new Error('No inherited pipes');
  const pipe = desktopPipe(input, output);
  // A ChildProcess error alone does not prove that a running client exited.
  // Keep its handles referenced until process exit, even if the plugin stops.
  child.on('error', () => { if (!child.pid) pipe.close(); });
  child.once('exit', pipe.close);
  return { child, pipe };
}

export async function waitForDesktop(pipe: DesktopPipe, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (!pipe.signal.aborted && Date.now() < until) {
    try {
      const version = await pipe.rpc<{ protocolVersion?: string }>('Browser.getVersion');
      const listing = await pipe.rpc<{ targetInfos: { url: string; type: string }[] }>('Target.getTargets');
      if (version.protocolVersion && listing.targetInfos.some(t => t.type === 'page' && t.url.startsWith('app:'))) return;
    } catch { /* The packaged client may still be starting. */ }
    await wait(250);
  }
  throw new Error('Desktop did not expose a local application page');
}
