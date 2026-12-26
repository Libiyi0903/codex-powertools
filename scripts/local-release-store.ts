import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { project, releases as localReleases } from '../src/backend/maintenance/local-release-store.ts';
export * from '../src/backend/maintenance/local-release-store.ts';

// A pre-guardian desktop may have written only one of the two receipts.
// Complete a missing receipt only when a rollback is actually requested.
// The shared store still owns verification and the accepted-version exchange.
export function releases(root = project) {
  const store = localReleases(root);
  async function restorePrevious(failed: string, allowed = () => true) {
    const dir = join(root, '.runtime'), lock = join(dir, 'release.lock');
    const read = (name: string) => {
      try { return readFileSync(join(dir, name), 'utf8').trim(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return null;
      }
    };
    if (!allowed() || existsSync(lock) || read('accepted') !== failed) return false;
    const pair = read('rollback-pair'), previous = read('previous');
    if ((pair === null) !== (previous === null)) {
      const prior = previous ?? pair?.split('\n')[1];
      if (!prior || prior.slice(0, 64) === failed.slice(0, 64) ||
          (pair !== null && pair !== failed + '\n' + prior)) return false;
      const ready = read('ready');
      const entries = await Promise.all([store.resolve(failed), store.resolve(prior)]);
      if (!entries.every(entry => entry && existsSync(new URL('../adapters/desktop/worker-pipe-client.ts', entry)))) return false;
      try { await mkdir(lock); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      try {
        if (!allowed() || read('accepted') !== failed || read('ready') !== ready ||
            read('previous') !== previous || read('rollback-pair') !== pair ||
            read('rejected') === prior || store.isQuarantined(prior.slice(0, 64))) return false;
        if (pair === null) await writeFile(join(dir, 'rollback-pair'), failed + '\n' + prior, { flag: 'wx' });
        else await writeFile(join(dir, 'previous'), prior, { flag: 'wx' });
      } finally { await rmdir(lock); }
      return store.rollback(failed, () => allowed() && read('ready') === ready);
    }
    return store.rollback(failed, allowed);
  }
  return { ...store, restorePrevious, rollback: restorePrevious };
}
