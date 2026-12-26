import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import threads, { Worker, type WorkerOptions } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';

// Run only inside the disposable test service. No instrumentation, marker or
// test import ever enters the source snapshot accepted by the publisher.
export function armWorkerFailures(dir: string) {
  const home = join(dir, 'fixture-home'), marker = join(home, 'armed');
  const id = process.env.PT_RECOVERY_ID;
  assert.match(id ?? '', /^[a-f0-9]{32}$/);
  assert.equal(basename(dir), 'codex-powertools-recovery-' + id);
  assert.equal(realpathSync(home), home);
  assert.equal(readFileSync(join(dir, 'owner.txt'), 'utf8'), id);
  threads.Worker = class FixtureWorker extends Worker {
    constructor(entry: string | URL, options?: WorkerOptions) {
      assert(entry instanceof URL);
      const file = fileURLToPath(entry);
      const key = basename(dirname(dirname(file)));
      assert.match(key, /^[a-f0-9]{64}-[a-f0-9]{8}$/);
      assert.equal(file, join(dir, 'copy', '.runtime', key, 'bootstrap', 'desktop-plugin-worker.ts'));
      assert.equal(options?.workerData?.home, home);
      super(entry, options);
      const send = this.postMessage.bind(this);
      this.postMessage = (message, transfer) => {
        if (['prepare','tick'].includes(message?.op) && existsSync(marker) &&
            readFileSync(marker, 'utf8') === key) {
          writeFileSync(marker + (message.op === 'tick' ? '.crash' : '.blocked'), '');
          void this.terminate();
          return;
        }
        send(message, transfer);
      };
    }
  };
  syncBuiltinESMExports();
}
