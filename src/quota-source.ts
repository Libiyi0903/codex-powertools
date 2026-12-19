import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { statSync, watch } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { quotaProtocol } from './quota-client.ts';
import type { QuotaResult, QuotaSource } from './quota.ts';

// Use the CLI shipped with this desktop package. The fallback supports an
// already-running P2 launcher which did not yet supply POWERTOOLS_CODEX_CLI.
async function installedCli(signal: AbortSignal): Promise<string | undefined> {
  if (process.platform !== 'win32' || signal.aborted) return;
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

// A connection is local to one verified login generation. Cap its lifetime
// even if no filesystem or desktop signal is delivered.
function openClient(cli: string, home: string, bindingSalt: string, invalidated: () => void,
    desktop?: Parameters<QuotaSource['read']>[1]) {
  const child = spawn(cli, ['app-server', '--listen', 'stdio://'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: home },
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const started = Date.now();
  let closed = false;
  let verified = false;
  let binding: string | undefined;
  let idle: NodeJS.Timeout | undefined;
  let pending: ((result: QuotaResult) => void) | undefined;

  function close(result: QuotaResult = { state: 'unavailable' }) {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    pending?.(result);
  }
  const protocol = quotaProtocol(home, message => {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
  }, (result, key) => {
    if (closed || !pending) return;
    if (result.state !== 'ready') return close(result);
    binding = key;
    verified = true;
    idle = setTimeout(close, 150_000);
    idle.unref();
    pending(result);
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
  child.on('error', () => close());
  child.stdin.on('error', () => close({ state: 'failed' }));
  child.stdout.on('error', () => close({ state: 'failed' }));
  child.once('close', () => close({ state: 'failed' }));
  lines.on('line', line => {
    if (closed || line.length > 1024 * 1024) return;
    try { protocol.receive(JSON.parse(line)); }
    catch { close({ state: 'failed' }); }
  });
  return {
    close,
    binding: () => binding,
    reusable: () => !closed && verified && !!binding && Date.now() >= started && Date.now() - started < 300_000,
    read(signal: AbortSignal): Promise<QuotaResult> {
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
        if (verified) protocol.repeat();
        else protocol.begin();
      });
    },
  };
}

const indicators = ['auth.json', 'accounts.json', 'config.toml'];
export function createQuotaSource(home: string, isolated = false, bindingSalt: string = randomUUID()): QuotaSource {
  let client: ReturnType<typeof openClient> | undefined;
  let onChange: ((force?: boolean) => void) | undefined;
  let watching = false;
  let hasAuthFile = false;
  function reset() {
    client?.close();
    client = undefined;
  }
  return {
    reset,
    binding: () => client?.binding(),
    // Only metadata, no reads of configuration contents or credentials.
    stamp() {
      const values = indicators.map(name => {
        const stat = statSync(join(home, name), { bigint: true, throwIfNoEntry: false });
        return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '-';
      });
      hasAuthFile = values[0] !== '-' || values[1] !== '-';
      return values.join('|');
    },
    watch(changed) {
      const watcher = watch(home, { persistent: false }, (_event, name) => {
        if (!name || indicators.includes(name.toLowerCase())) changed();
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
    async read(signal, desktop) {
      // A test profile never communicates with a real account.
      if (isolated || signal.aborted) return { state: 'unavailable' };
      if (!watching || !hasAuthFile || !client?.reusable()) {
        reset();
        const cli = await installedCli(signal);
        if (!cli || signal.aborted) return { state: 'unavailable' };
        client = openClient(cli, home, bindingSalt, () => onChange?.(true), desktop);
      }
      const active = client;
      const result = await active.read(signal);
      if (!watching || !hasAuthFile || !active.reusable()) active.close();
      return result;
    },
  };
}
