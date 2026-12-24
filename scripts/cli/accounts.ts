import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, normalize, relative } from 'node:path';
import { openConnection } from '../../src/adapters/app-server/account-source.ts';
import { identityProtocol, quotaProtocol, usageProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import type { IdentityRead } from '../../src/adapters/app-server/account-protocol.ts';
import type { QuotaOwner, QuotaResult } from '../../src/contracts/quota.ts';
import type { ResetSummary } from '../../src/contracts/personal-reset.ts';
import type { UsageView } from '../../src/contracts/account-usage.ts';
import { localPath } from '../../src/backend/session/session-activity.ts';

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

// Resolve only explicit binaries and known npm layouts; never invoke a shell
// shim or search the current project for an executable.
export function resolveCli(env: NodeJS.ProcessEnv = process.env): Installation | undefined {
  const explicit = env.POWERTOOLS_CLI_PATH;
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
