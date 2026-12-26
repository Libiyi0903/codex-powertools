import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { openConnection } from '../../src/adapters/app-server/account-source.ts';
import { identityProtocol, quotaProtocol, usageProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import type { IdentityRead } from '../../src/adapters/app-server/account-protocol.ts';
import type { QuotaOwner, QuotaResult } from '../../src/contracts/quota.ts';
import type { ResetSummary } from '../../src/contracts/personal-reset.ts';
import type { UsageView } from '../../src/contracts/account-usage.ts';
import { localPath } from '../../src/backend/session/session-activity.ts';
import { linuxLocalPath, linuxPrivateHome, trustedMode, trustedParents } from './linux-paths.ts';

type Executable = Parameters<typeof openConnection>[0];
export type Installation = { executable: Executable; kind: 'desktop-bundled' | 'standalone' | 'npm' };
export type Limits = { result: QuotaResult; owner?: QuotaOwner; personal?: ResetSummary };
type Protocol = { begin(): void; receive(value: unknown): void };
type Exchange<T> = (send: (msg: object) => void, finish: (result: T) => void) => Protocol;

function file(path: string) {
  try { return isAbsolute(path) && statSync(path).isFile(); } catch { return false; }
}

function candidate(path: string): Installation | undefined {
  if (!localPath(path) || !file(path)) return;
  if (/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(path))
    return { executable: { nodeScript: path }, kind: 'npm' };
  if (!(process.platform === 'win32' ? /[\\/]codex\.exe$/i : /\/codex$/).test(path)) return;
  return { executable: path, kind: /[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(path) ? 'desktop-bundled' : 'standalone' };
}

// An ELF header checks format and architecture, not publisher identity.
// Only inspect trusted locations, never execute a candidate to identify it.
export function linuxNativeHeader(header: Buffer) {
  return header.length >= 20 && header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1 &&
    [2, 3].includes(header.readUInt16LE(16)) && header.readUInt16LE(18) === 62;
}

function readTrusted(path: string, headerOnly: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || !trustedMode(s) || (s.mode & 0o6000) || !headerOnly && s.size > 128 * 1024) return;
    const buf = Buffer.alloc(headerOnly ? 20 : s.size);
    if (readSync(fd, buf, 0, buf.length, 0) === buf.length) return buf;
  } finally { closeSync(fd); }
}

const npmEntry = '/node_modules/@openai/codex/bin/codex.js';
const nativeEntry = /\/(?:codex|codex-x86_64-unknown-linux-(?:musl|gnu)|codex\/versions\/v?\d+\.\d+\.\d+(?:-[\w.-]+)?)$/;
function linuxCandidate(path: string, source: 'path' | 'explicit' | 'pinned'): Installation | undefined {
  if (!nativeEntry.test(path) && !path.endsWith(npmEntry)) return;
  const target = linuxLocalPath(path);
  if (!target || target.endsWith('/resources/codex') || source === 'pinned' && target !== path) return;
  try {
    if (source === 'path') {
      const cwd = process.cwd();
      const inProject = (file: string) => dirname(file) === cwd ||
        cwd !== '/' && cwd !== homedir() && file.startsWith(cwd + '/');
      if (inProject(target) || inProject(path) || path.endsWith('/node_modules/.bin/codex')) return;
    }
    if (target !== path) {
      const link = lstatSync(path);
      const parent = linuxLocalPath(dirname(path));
      if (!parent || !trustedParents(join(parent, 'codex')) || link.uid !== 0 && link.uid !== process.getuid!()) return;
    }
    if (!trustedParents(target)) return;
    const s = statSync(target);
    if (!s.isFile() || !trustedMode(s) || (s.mode & 0o6000)) return;
    accessSync(target, constants.R_OK | constants.X_OK);
    if (target.endsWith(npmEntry)) {
      const manifestPath = join(dirname(dirname(target)), 'package.json');
      if (linuxLocalPath(manifestPath) !== manifestPath) return;
      const manifest = readTrusted(manifestPath, false);
      if (!manifest) return;
      const pkg = JSON.parse(manifest.toString('utf8'));
      if (pkg.name === '@openai/codex' && ['bin/codex.js', './bin/codex.js'].includes(pkg.bin?.codex))
        return { executable: { nodeScript: target }, kind: 'npm' };
      return;
    }
    if (!nativeEntry.test(path) || !nativeEntry.test(target)) return;
    const header = readTrusted(target, true);
    if (header && linuxNativeHeader(header)) return { executable: target, kind: 'standalone' };
  } catch { /* Missing permission, executable or package metadata. */ }
}

// Resolve only explicit binaries and known npm layouts; never invoke a shell
// shim or search the current project for an executable.
export function resolveCli(env: NodeJS.ProcessEnv = process.env): Installation | undefined {
  const explicit = env.POWERTOOLS_CLI_PATH;
  if (process.platform === 'linux') {
    if (explicit !== undefined) return linuxCandidate(explicit, 'explicit');
    for (const dir of (env.PATH ?? '').split(delimiter)) {
      if (!isAbsolute(dir) || !relative(dir, process.cwd()) || dir.split('/').includes('..')) continue;
      const found = linuxCandidate(join(dir, 'codex'), 'path');
      if (found) return found;
    }
    return;
  }
  if (explicit) return candidate(normalize(explicit));
  let bundled: Installation | undefined;
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!localPath(dir) || !relative(dir, process.cwd())) continue;
    const native = candidate(join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex'));
    if (native?.kind === 'desktop-bundled') bundled ??= native;
    else if (native) return native;
    if (process.platform === 'win32' && existsSync(join(dir, 'codex.cmd'))) {
      const npm = candidate(join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
      if (npm) return npm;
    }
  }
  return bundled;
}

export type Accounts = {
  salt: string;
  identity(signal: AbortSignal): Promise<IdentityRead>;
  quota(signal: AbortSignal, details: boolean): Promise<Limits>;
  workspace(signal: AbortSignal, owner: QuotaOwner): Promise<UsageView>;
};

export function accounts(home: string, installation: Installation | undefined): Accounts {
  const salt = randomUUID();
  function exchange<T>(signal: AbortSignal, protocol: Exchange<T>, failure: (state: 'unavailable' | 'failed' | 'timeout') => T) {
    if (signal.aborted || !installation) return Promise.resolve(failure('unavailable'));
    const cli = installation.executable;
    if (process.platform === 'linux') {
      // A dashboard can outlive an upgrade or a directory replacement.
      const path = typeof cli === 'string' ? cli : cli.nodeScript;
      if (linuxPrivateHome(home) !== home || linuxCandidate(path, 'pinned')?.kind !== installation.kind)
        return Promise.resolve(failure('unavailable'));
    }
    return new Promise<T>(resolve => {
      let closed = false;
      const conn = openConnection(cli, home, value => flow.receive(value), state => finish(failure(state)));
      const flow = protocol(conn.send, finish);
      const timer = setTimeout(() => finish(failure('timeout')), 25_000);
      const abort = () => finish(failure('unavailable'));
      function finish(value: T) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        conn.close();
        resolve(value);
      }
      signal.addEventListener('abort', abort, { once: true });
      flow.begin();
    });
  }
  return {
    salt,
    identity: signal => exchange<IdentityRead>(signal,
      (send, done) => identityProtocol(home, salt, send, done), state => ({ state })),
    quota: (signal, details) => exchange<Limits>(signal, (send, done) => {
      const flow = quotaProtocol(home, send, (result, binding, verified) => done({ result,
        owner: binding && verified ? { binding, member: verified.member } : undefined,
        personal: details ? verified?.personal : undefined,
      }), { bindingSalt: salt });
      return { begin: () => flow.begin(details), receive: flow.receive };
    }, state => ({ result: { state } })),
    workspace: (signal, owner) => exchange<UsageView>(signal,
      (send, done) => usageProtocol(home, salt, owner, send, done), state => ({ state })),
  };
}
