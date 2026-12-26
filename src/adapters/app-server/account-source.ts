import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lstatSync, statSync, watch } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { createInterface } from 'node:readline';
import { quotaProtocol, usageProtocol } from './account-protocol.ts';
import type { QuotaRead, QuotaSource } from '../../backend/quota/quota-controller.ts';
import type { UsageReader, UsageView } from '../../contracts/account-usage.ts';

const linuxBundle = '/usr/lib/chatgpt/resources/codex';
type FileInfo = Pick<BigIntStats, 'uid' | 'mode' | 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs' | 'isFile' | 'isDirectory'>;

// linux-daily.py passes the identity of the exact package file it hashed.
// Never follow a package upgrade or fall back to a CLI on the user's PATH.
function trustedFile(info: FileInfo, stamp: string) {
  return info.isFile() && info.uid === 0n && !(info.mode & 0o6022n) && !!(info.mode & 0o001n) &&
    [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') === stamp;
}

export function linuxDesktopCli(env: NodeJS.ProcessEnv, uid: number,
    inspect: (path: string) => FileInfo = path => lstatSync(path, { bigint: true })) {
  const state = env.POWERTOOLS_LINUX_STATE;
  const stamp = env.POWERTOOLS_LINUX_CLI_STAMP;
  if (uid <= 0 || env.POWERTOOLS_CODEX_CLI !== linuxBundle || !stamp ||
      !state || !posix.isAbsolute(state) || posix.normalize(state) !== state || state.endsWith('/')) return;
  try {
    const root = inspect(state);
    if (!root.isDirectory() || root.uid !== BigInt(uid) || root.mode & 0o077n) return;
    for (const path of ['/', '/usr', '/usr/lib', '/usr/lib/chatgpt', '/usr/lib/chatgpt/resources']) {
      const info = inspect(path);
      if (!info.isDirectory() || info.uid !== 0n || info.mode & 0o022n) return;
    }
    if (trustedFile(inspect(linuxBundle), stamp)) return linuxBundle;
  } catch { /* Missing, unreadable or replaced package. */ }
}

// The Windows fallback supports older launchers without POWERTOOLS_CODEX_CLI.
async function installedCli(signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return;
  if (process.platform === 'linux') return linuxDesktopCli(process.env, process.getuid!());
  if (process.platform !== 'win32') return;
  const configured = process.env.POWERTOOLS_CODEX_CLI;
  if (configured && isAbsolute(configured) && /[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(configured)) return configured;
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const query = '$p = @(Get-AppxPackage -Name OpenAI.Codex); if ($p.Count -eq 1) { ' +
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Join-Path $p[0].InstallLocation 'app\\resources\\codex.exe' }";
  return new Promise(resolve => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true, encoding: 'utf8', timeout: 6000, signal }, (error, stdout) => {
        const file = stdout.trim();
        resolve(!error && isAbsolute(file) && !/[\r\n]/.test(file) ? file : undefined);
      });
  });
}

export function openConnection(cli: string | { nodeScript: string }, home: string, receive: (value: unknown) => void,
    failed: (state: 'unavailable' | 'failed') => void) {
  const args = ['app-server', '--listen', 'stdio://'];
  if (typeof cli !== 'string') args.unshift(cli.nodeScript);
  const child = spawn(typeof cli === 'string' ? cli : process.execPath, args, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: home },
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let closed = false;
  child.on('error', () => failed('unavailable'));
  child.stdin.on('error', () => failed('failed'));
  child.stdout.on('error', () => failed('failed'));
  lines.on('error', () => failed('failed'));
  child.once('close', () => failed('failed'));
  lines.on('line', line => {
    if (closed || line.length > 1024 * 1024) return;
    try { receive(JSON.parse(line)); }
    catch { failed('failed'); }
  });
  return {
    send(message: object) {
      if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
    },
    close() {
      closed = true;
      lines.close();
      child.stdin.end();
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    },
  };
}

export function createUsageReader(home: string, isolated: boolean, bindingSalt: string): UsageReader {
  return async ({ binding, member }, signal) => {
    if (isolated || signal.aborted) return { state: 'unavailable' };
    if (!binding || !member || !bindingSalt) return { state: 'identity' };
    const cli = await installedCli(signal);
    if (!cli || signal.aborted) return { state: 'unavailable' };
    return new Promise<UsageView>(resolve => {
      let closed = false;
      const connection = openConnection(cli, home, value => protocol.receive(value), state => finish({ state }));
      const protocol = usageProtocol(home, bindingSalt, { binding, member }, connection.send, finish);
      const abort = () => finish({ state: 'unavailable' });
      const timer = setTimeout(() => finish({ state: 'timeout' }), 25_000);
      function finish(view: UsageView) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        connection.close();
        resolve(view);
      }
      signal.addEventListener('abort', abort, { once: true });
      protocol.begin();
    });
  };
}

// A connection is local to one verified login generation. Cap its lifetime
// even if no filesystem or desktop signal is delivered.
function openClient(cli: string, home: string, bindingSalt: string, invalidated: () => void,
    desktop?: Parameters<QuotaSource['read']>[1]) {
  const connection = openConnection(cli, home, value => protocol.receive(value), state => close({ state }));
  const started = Date.now();
  let closed = false;
  let verified = false;
  let binding: string | undefined;
  let idle: NodeJS.Timeout | undefined;
  let pending: ((result: QuotaRead) => void) | undefined;

  function close(result: QuotaRead = { state: 'unavailable' }) {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    connection.close();
    pending?.(result);
  }
  const protocol = quotaProtocol(home, connection.send, (result, key, account) => {
    if (closed || !pending) return;
    binding = key;
    const reply = account ? { ...result, verified: account } : result;
    if (result.state !== 'ready') return close(reply);
    verified = true;
    idle = setTimeout(close, 150_000);
    idle.unref();
    pending(reply);
  }, {
    bindingSalt, desktop,
    invalidated() {
      if (closed || !verified) return;
      close({ state: 'identity' });
      // An initial signed-out reply is a terminal result, not a reason to
      // repeatedly start new processes. Only revoke a previously warm session.
      invalidated();
    },
  });
  return {
    close,
    binding: () => binding,
    reusable: () => !closed && verified && !!binding && Date.now() >= started && Date.now() - started < 300_000,
    read(signal: AbortSignal, detailed: boolean): Promise<QuotaRead> {
      if (closed || pending || signal.aborted) return Promise.resolve({ state: 'unavailable' });
      clearTimeout(idle);
      return new Promise(resolve => {
        const abort = () => close();
        const timer = setTimeout(() => close({ state: 'timeout' }), 25_000);
        pending = result => {
          pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          resolve(result);
        };
        signal.addEventListener('abort', abort, { once: true });
        if (verified) protocol.repeat(detailed);
        else protocol.begin(detailed);
      });
    },
  };
}

// 模型和推理强度也会写入 config.toml，不能据此判定登录身份变化。
const authFiles = ['auth.json', 'accounts.json'];

function fileStamp(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '-';
}

export function createQuotaSource(home: string, isolated = false, bindingSalt: string = randomUUID()): QuotaSource {
  let client: ReturnType<typeof openClient> | undefined;
  let onChange: ((force?: boolean) => void) | undefined;
  let watching = false;
  let hasAuthFile = false;
  let clientConfig: string | undefined;
  function reset() {
    client?.close();
    client = undefined;
  }
  return {
    reset,
    binding: () => client?.binding(),
    // Only metadata, no reads of configuration contents or credentials.
    stamp() {
      const values = authFiles.map(name => fileStamp(join(home, name)));
      hasAuthFile = values.some(value => value !== '-');
      return values.join('|');
    },
    watch(changed) {
      const watcher = watch(home, { persistent: false }, (_event, name) => {
        if (!name || authFiles.includes(name.toLowerCase())) changed();
      });
      onChange = changed;
      watching = true;
      watcher.on('error', () => {
        watching = false;
        watcher.close();
        changed(true);
      });
      return () => {
        watching = false;
        onChange = undefined;
        watcher.close();
      };
    },
    async read(signal, desktop, detailed = false) {
      // A test profile never communicates with a real account.
      if (isolated || signal.aborted) return { state: 'unavailable' };
      // 配置变化只影响下次正常查询是否复用旧连接，不清空额度或打断当前请求。
      const config = fileStamp(join(home, 'config.toml'));
      if (!watching || !hasAuthFile || clientConfig !== config || !client?.reusable()) {
        reset();
        const cli = await installedCli(signal);
        if (!cli || signal.aborted) return { state: 'unavailable' };
        client = openClient(cli, home, bindingSalt, () => onChange?.(true), desktop);
        clientConfig = config;
      }
      const active = client;
      const result = await active.read(signal, detailed);
      if (!watching || !hasAuthFile || !active.reusable()) active.close();
      return result;
    },
  };
}
