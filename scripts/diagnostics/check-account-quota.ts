import { setTimeout as wait } from 'node:timers/promises';
import { codexHome } from '../../src/adapters/local-session/thread-index.ts';
import { QuotaService } from '../../src/backend/quota/quota-controller.ts';
import { createQuotaSource } from '../../src/adapters/app-server/account-source.ts';

// The diagnostic goes through the same source, identity checks, watcher and
// cache as the desktop. Never output account fields, messages or raw errors.
const service = new QuotaService(createQuotaSource(codexHome()));
try {
  let first = service.sample();
  const deadline = Date.now() + 35_000;
  while (first.state === 'loading' && Date.now() < deadline) {
    await wait(100);
    first = service.sample();
  }
  if (first.state === 'ready') {
    const stable = service.sample() === first;
    const windows = first.windows.map(w => ({
      minutes: w.minutes, remainingPercent: w.remaining, hasResetTime: w.resetsAt !== null,
      weeklyPaceAvailable: w.minutes === 10080 && w.resetsAt !== null &&
        w.resetsAt * 1000 > Date.now() && w.resetsAt * 1000 - Date.now() <= 604_800_000,
    }));
    console.log(JSON.stringify({ state: first.state, stable, windows }));
    if (!stable) process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ state: first.state, windows: [] }));
    process.exitCode = 1;
  }
} catch {
  console.error('额度只读检查未完成。');
  process.exitCode = 1;
} finally { service.clear(); }
