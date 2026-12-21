// One fresh app-server per probe. Never read auth files, transcripts or cached quota.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

function codexLimit(result) {
  const byId = result?.rateLimitsByLimitId;
  const limits = byId?.codex ?? result?.rateLimits;
  if (limits?.limitId != null && limits.limitId !== 'codex') return null;
  return limits;
}

export function summarizeWindows(result) {
  const limits = codexLimit(result);
  if (!limits) return [];

  const windows = [];
  for (const entry of [limits.primary, limits.secondary]) {
    if (!entry) continue;
    const { windowDurationMins, usedPercent, resetsAt } = entry;
    if (!Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0) continue;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
    windows.push({
      minutes: windowDurationMins,
      remainingPercent: Number((100 - usedPercent).toFixed(4)),
      hasResetTime: Number.isSafeInteger(resetsAt) && resetsAt > 0,
    });
  }
  return windows.sort((a, b) => a.minutes - b.minutes);
}

export function windowDiagnostics(result) {
  const limits = codexLimit(result);
  const slots = [limits?.primary, limits?.secondary].filter(Boolean);
  const all = [result?.rateLimits, ...Object.values(result?.rateLimitsByLimitId ?? {})];
  return {
    rawCodexWindows: slots.length,
    hasFiveHourCodexWindow: slots.some(slot => slot.windowDurationMins === 300),
    hasAnyFiveHourWindow: all.some(bucket =>
      bucket?.primary?.windowDurationMins === 300 || bucket?.secondary?.windowDurationMins === 300),
  };
}

function failureKind(error) {
  const message = String(error?.message ?? '');
  if (/401|403|login|log in|not authenticated|unauthorized|requires .*auth/i.test(message)) return 'auth-unavailable';
  if (/network|connect|timed out|error sending request|dns/i.test(message)) return 'connection-failed';
  return 'request-failed';
}

async function probe() {
  const cli = process.argv[2] || (process.platform === 'win32' ? 'codex.exe' : 'codex');
  const child = spawn(cli, ['app-server', '--listen', 'stdio://'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let stopped = false;
  let phase = 'initialize';
  const response = await new Promise(resolve => {
    const timer = setTimeout(() => finish('timeout'), 25_000);
    function finish(status, windows = [], diagnostics) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      // Closing stdin normally stops the private child. Never signal an existing desktop process.
      if (child.pid && child.exitCode === null) {
        const cleanup = setTimeout(() => child.kill(), 2_000);
        child.once('exit', () => clearTimeout(cleanup));
        cleanup.unref();
      }
      resolve({ phase, status, windows, diagnostics });
    }
    const send = request => child.stdin.write(JSON.stringify(request) + '\n');
    child.on('error', () => finish('spawn-failed'));
    child.stdin.on('error', () => finish('stdin-closed'));
    child.stdout.on('error', () => finish('stdout-closed'));
    child.once('close', () => finish('server-closed'));
    child.once('spawn', () => send({
      id: 1, method: 'initialize',
      params: { clientInfo: { name: 'codex_powertools_quota_probe', version: '0.1.0' } },
    }));
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (stopped || !message || message.method) return;
      if (message.id !== (phase === 'initialize' ? 1 : 2)) return;
      if (message.error) return finish(failureKind(message.error));
      if (!message.result) return finish('empty-response');
      if (phase === 'initialize') {
        phase = 'account/rateLimits/read';
        send({ method: 'initialized' });
        send({ id: 2, method: phase });
        return;
      }
      const windows = summarizeWindows(message.result);
      finish(windows.length ? 'ok' : 'no-valid-windows', windows, windowDiagnostics(message.result));
    });
  });
  return response;
}

if (import.meta.main) {
  const result = await probe().catch(() => ({ status: 'probe-failed', windows: [] }));
  console.log(JSON.stringify(result));
  if (result.status !== 'ok') process.exitCode = 1;
}
