import { appendFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { desktopStateDir } from './local-release-store.ts';

import type { WorkerFailure } from './worker-supervisor.ts';

type FaultStage = WorkerFailure['operation'] | 'desktop' | 'selection' | 'start' | 'handover' |
  'poll' | 'maintenance' | 'recovery' | 'host' | 'transport';
type Reason = WorkerFailure['reason'] | 'selection-changed' | 'restore-failed' | 'unavailable' |
  'rejected' | 'failed' | 'rollback' | 'suspended' | 'lost' | 'restarted' | 'exit';

// Never serialize an exception, process arguments, IPC packets, or page identifiers.
// Bounded local records are best effort. A locked log cannot stop the desktop.
export async function recordFault(root: string, stage: FaultStage, reason: Reason, attempts: number, release?: string) {
  try {
    const file = join(desktopStateDir(root), 'failures.jsonl');
    const row = JSON.stringify({
      at: Date.now(), stage, reason, attempts,
      release: release && /^[0-9a-f]{10}$/.test(release) ? release : undefined,
    }) + '\n';
    const size = (await stat(file).catch(() => undefined))?.size ?? 0;
    if (size >= 64 * 1024) {
      await rename(file, file + '.previous');
      await writeFile(file, row, { flag: 'wx' });
    } else await appendFile(file, row);
  } catch { /* The service may be losing access to its state directory. */ }
}
