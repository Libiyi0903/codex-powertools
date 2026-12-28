import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { linuxLocalPath } from '../cli/linux-paths.ts';
import { isPhase, reportDetail, type Detail, type Phase } from './linux-diagnostics.ts';
import { linuxInbox } from './linux-inbox.ts';

type Release = { entry: URL; hash: string };
export type LinuxUpdates = {
  fallback: Release;
  initial(): Promise<Release>;
  candidate: ReturnType<typeof linuxInbox>['candidate'];
  report(current: string, phase: Phase, windows: number, mounted: number, detail?: Detail): void;
};

// Never read a key or a destination from the exchange directory. Only a
// deliberately paired installation reports anything back to the developer.
export const robotShare = '/mnt/hgfs/Robot/powertools-dev';
const digest = /^[0-9a-f]{64}$/;

// Keep at most one in-flight write and the newest snapshot. In particular a
// slow or unmounted share must not block local evidence or the next probe.
function latest(write: (data: string) => Promise<void>) {
  let pending = false, queued: string | undefined;
  function submit(data: string) {
    if (pending) { queued = data; return; }
    pending = true;
    void write(data).catch(() => {}).finally(() => {
      pending = false;
      const next = queued;
      queued = undefined;
      if (next !== undefined) submit(next);
    });
  }
  return submit;
}

async function replace(dir: string, name: string, data: string) {
  if (await realpath(dir) !== dir) return;
  const tmp = join(dir, randomUUID() + '.tmp');
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(data); }
    finally { await handle.close(); }
    await rename(tmp, join(dir, name));
  }
  catch { await unlink(tmp).catch(() => {}); }
}

function separate(a: string, b: string) {
  const path = relative(a, b);
  return isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
}

export function pairedUpdates(root: string, state: string, share: string): LinuxUpdates | undefined {
  const host = basename(root);
  if (!state || !digest.test(host)) return;
  const pin = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).powertoolsUbuntu;
  if (pin?.schema !== 1 || !digest.test(pin.source) || !/^MCowBQYDK2VwAyEA[a-zA-Z0-9+/]{43}=$/.test(pin.publicKey)) return;
  const inbox = linuxInbox(state, share, pin.publicKey, host);
  const fallback = { entry: pathToFileURL(join(root, 'src/bootstrap/desktop-plugin-worker.ts')), hash: pin.source };
  const session = randomUUID();
  let last = '', written = 0, since = 0, attempts = 0;
  const history: string[] = [];
  const send = latest(data => replace(share, 'ubuntu.json', data));
  const save = latest(async data => {
    if (!separate(state, share) || !separate(share, state)) return;
    const info = await lstat(state);
    if (!info.isDirectory() || (process.platform === 'linux' && (info.uid !== process.getuid!() ||
        (info.mode & 0o077) || linuxLocalPath(state, false, true) !== state))) return;
    await replace(state, 'hot-updates.jsonl', data);
  });
  return {
    fallback,
    async initial() { return await inbox.accepted() ?? fallback; },
    candidate: inbox.candidate,
    report(source, phase, windows, mounted, detail) {
      if (typeof source !== 'string' || !digest.test(source) || !isPhase(phase) || !Number.isInteger(windows) ||
          !Number.isInteger(mounted) || mounted < 0 || mounted > windows || windows > 1024) return;
      const feed = inbox.status(), heartbeat = Date.now();
      const info = reportDetail(phase, detail);
      const key = [source, phase, windows, mounted, feed, info?.stage, info?.reason, info?.target].join('/');
      const repeat = last === key && heartbeat >= written;
      if (!repeat) { since = heartbeat; attempts = 0; }
      attempts = Math.min(0x7fffffff, attempts + 1);
      // Count every probe, even those between shared heartbeats. A switch
      // records the final count for the preceding reason before clearing it.
      const row = { session, source, phase, windows, mounted, feed, heartbeat };
      if (repeat) history.pop();
      history.push(JSON.stringify({ ...row, ...info, since, attempts }));
      if (history.length > 64) history.shift();
      if (repeat && heartbeat - written < 4000) return;
      last = key;
      written = heartbeat;
      if (!repeat || info) save(history.join('\n') + '\n');
      send(JSON.stringify({ ...row, diagnostic: info && { ...info, target: info.target.slice(0, 10), since, attempts } }));
    },
  };
}

export function linuxUpdates() {
  try {
    return pairedUpdates(fileURLToPath(new URL('../../', import.meta.url)),
      process.env.POWERTOOLS_LINUX_STATE ?? '', robotShare);
  } catch { /* An unpaired or damaged setting must not block normal startup. */ }
}
