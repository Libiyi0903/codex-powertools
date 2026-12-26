import { appendFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { desktopStateDir } from './local-release-store.ts';

type Operation = 'prepare' | 'tick' | 'pause';
export class WorkerFailure extends Error {
  readonly operation: Operation;
  readonly reason: 'timeout' | 'exit' | 'rejected';
  constructor(operation: Operation, reason: WorkerFailure['reason']) {
    super('Worker not ready');
    this.operation = operation;
    this.reason = reason;
  }
}

export type FaultStage = Operation | 'load' | 'update' | 'status' | 'recovery' | 'host' | 'transport';
type Reason = WorkerFailure['reason'] | 'failed' | 'rollback' | 'suspended' | 'lost' | 'restarted';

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
