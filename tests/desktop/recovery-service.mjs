// Entry for the Win32 fixture only. Run the production host against a synthetic home.
import { armWorkerFailures } from '../fixtures/recovery-worker.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { serviceConnection } from '../../scripts/desktop-service.ts';
import { controls, runHost } from '../../scripts/desktop-plugin-host.ts';

const dir = realpathSync(process.cwd()), id = process.env.PT_RECOVERY_ID;
assert.match(id ?? '', /^[a-f0-9]{32}$/);
assert.equal(basename(dir), 'codex-powertools-recovery-' + id);
assert.equal(readFileSync(join(dir, 'owner.txt'), 'utf8'), id);
assert.equal(process.env.CODEX_HOME, join(dir, 'user', '.codex'));
const root = join(dir, 'copy'), home = join(dir, 'fixture-home');
assert.equal(realpathSync(root), root);
assert.equal(realpathSync(home), home);
armWorkerFailures(dir);
const io = controls(root, process.argv[2]);
const pipe = serviceConnection();
await runHost(pipe, {
  ...io,
  async next() {
    if (existsSync(join(home, io.run))) process.exit(73);
    return io.next();
  },
}, root, home);
process.exit(0);
