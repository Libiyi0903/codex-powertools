import { fork, type ChildProcess } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { releaseChannel, type DesktopPipe } from './desktop-pipe.ts';
import { recordFault } from './desktop-faults.ts';

// The package launcher and the physical debugging pipes stay here. Only the
// expendable service loads the update loop and runs plugin workers. It has
// IPC, not inherited desktop handles or a desktop launch command.
const allowed = new Set([
  'Browser.getVersion', 'Target.getTargets', 'Target.attachToTarget', 'Target.detachFromTarget',
  'Page.getFrameTree', 'Page.createIsolatedWorld', 'Page.bringToFront',
  'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObject',
]);

export type Mode = 'active' | 'paused' | 'suspended' | `wait:${string}`;
export function isMode(value: unknown): value is Mode {
  return value === 'active' || value === 'paused' || value === 'suspended' ||
    (typeof value === 'string' && /^wait:[a-f0-9]{64}-[a-f0-9]{8}$/.test(value));
}
async function supervise(pipe: DesktopPipe, service: URL, args: string[], signal: AbortSignal,
    state: { mode: Mode }) {
  const channel = releaseChannel(pipe);
  try {
    const host = fork(service, [...args, state.mode], { execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced' });
    return await new Promise<boolean>(resolve => {
      let timer: NodeJS.Timeout | undefined;
      let complete = false, settled = false;
      function disconnect() {
        if (timer || settled) return;
        // Only this service child, never the desktop. A dead service cannot
        // keep using an obsolete session after a replacement starts.
        timer = setTimeout(() => {
          try { host.kill(); } catch { /* Keep the pipe even when the service cannot be stopped. */ }
        }, 3000);
        try { if (host.connected) host.disconnect(); } catch { /* Already disconnected. */ }
      }
      function done(normal: boolean) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', disconnect);
        resolve(normal);
      }
      host.on('error', () => { if (!host.pid) done(false); else disconnect(); });
      host.once('disconnect', disconnect);
      // Stop is an intent. Even a service crash during teardown must not
      // restart the plugin after the user has explicitly stopped it.
      host.once('exit', () => done(complete));
      host.on('message', packet => {
        if (signal.aborted || settled || timer || !packet || typeof packet !== 'object') return;
        if ('mode' in packet && isMode(packet.mode)) {
          state.mode = packet.mode;
          return;
        }
        if ('stopped' in packet && packet.stopped === true) { complete = true; return; }
        if (!('id' in packet) || !Number.isSafeInteger(packet.id) ||
            !('method' in packet) || typeof packet.method !== 'string' || !allowed.has(packet.method) ||
            (/^(?:Page|Runtime)\./.test(packet.method) && (!('sessionId' in packet) ||
              typeof packet.sessionId !== 'string' || !packet.sessionId))) {
          disconnect();
          return;
        }
        try { channel.port.postMessage(packet); } catch { disconnect(); }
      });
      channel.port.on('message', reply => {
        if (settled || timer || !host.connected) return;
        try { host.send(reply, error => { if (error) disconnect(); }); }
        catch { disconnect(); }
      });
      signal.addEventListener('abort', disconnect, { once: true });
      if (signal.aborted) disconnect();
    });
  } finally {
    channel.port.close();
    channel.close();
  }
}

export async function guardDesktop(client: ChildProcess, pipe: DesktopPipe, root: string,
    service: URL, args: string[], onState: (state: 'starting' | 'protected' | 'stopped' | 'client-closed') => Promise<void>) {
  const done = new AbortController();
  const exited = new Promise<void>(resolve => {
    function finish() { done.abort(); resolve(); }
    client.once('exit', finish);
    client.on('error', () => { if (!client.pid) finish(); });
    if (client.exitCode !== null || client.signalCode !== null) finish();
    else client.ref();
  });
  const signal = AbortSignal.any([pipe.signal, done.signal]);
  const record = async (state: Parameters<typeof onState>[0]) => {
    try { await onState(state); } catch { /* Status failures cannot end the client. */ }
  };
  const state: { mode: Mode } = { mode: 'active' };
  let failures = 0, stopped = false;
  try {
    while (!signal.aborted) {
      const start = Date.now();
      const clean = await supervise(pipe, service, args, signal, state).catch(() => false);
      if (signal.aborted) break;
      if (clean) { stopped = true; break; }
      if (Date.now() - start > 60_000) failures = 0;
      await recordFault(root, 'host', 'exit', ++failures);
      if (failures >= 3) break;
      await record('starting');
      await wait(500 * failures, undefined, { signal }).catch(() => {});
    }
  } finally {
    // An explicit plugin stop, protocol error, or exhausted retries must
    // never signal EOF to a running Electron application.
    if (!done.signal.aborted) {
      if (!stopped) await recordFault(root, pipe.signal.aborted ? 'transport' : 'host',
        pipe.signal.aborted ? 'lost' : 'suspended', failures);
      const renew = () => record(stopped ? 'stopped' : 'protected');
      await renew();
      while (!done.signal.aborted) {
        await wait(7000, undefined, { signal: done.signal }).catch(() => {});
        if (!done.signal.aborted) await renew();
      }
    }
    await exited;
    pipe.close();
    await record('client-closed');
  }
}
