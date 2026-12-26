// Run the ordinary launch scenario with two additional live pipe clients.
// None of the three profiles or processes comes from the user's desktop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { openDesktop, waitForDesktop } from '../../scripts/private-pipe-launcher.ts';

const [, , exe, root] = process.argv;
const base = await realpath(tmpdir());
const pattern = /^codex-powertools-pipe-test-[a-f0-9]{32}$/;
assert(exe && root && pattern.test(relative(base, await realpath(root))));

function checkMemory(remaining: number) {
  if (freemem() < (3 + remaining) * 1024 ** 3) throw new Error('Insufficient free RAM for remaining desktops');
}

async function withPeer<T>(run: (id: number) => Promise<T>): Promise<T> {
  const dir = join(base, 'codex-powertools-pipe-test-' + randomUUID().replaceAll('-', ''));
  await mkdir(dir);
  try {
    await mkdir(join(dir, 'profile'));
    await mkdir(join(dir, 'empty-home'));
    const { child, pipe } = await openDesktop(exe!, dir, undefined, true);
    // The production launcher unreferences the child. Keep our test handle
    // alive until exit is confirmed, including when the pipe closes first.
    child.ref();
    try {
      assert(child.pid);
      await waitForDesktop(pipe);
      const result = await run(child.pid);
      await waitForDesktop(pipe, 5000);
      assert.equal(child.exitCode, null);
      return result;
    } finally {
      // Only this launch's inherited pipe and original process handle.
      if (!pipe.signal.aborted) await pipe.rpc('Browser.close').catch(() => {});
      for (let n = 0; n < 30 && child.exitCode === null && !child.signalCode; n++) await wait(100);
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
        child.kill();
        await done;
      }
      pipe.close();
    }
  } finally {
    assert.equal(await realpath(dir), dir);
    assert.match(relative(base, dir), pattern);
    await rm(dir, { recursive: true, maxRetries: 10, retryDelay: 150 });
  }
}

checkMemory(3);
await withPeer(first => {
  checkMemory(2);
  return withPeer(async second => {
    checkMemory(1);
    const driver = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', join(import.meta.dirname, 'lifecycle.ps1'),
      '-FixtureRoot', root, '-Executable', exe, '-PeerIds', [first, second].join(',')],
    { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
    const [exit] = await once(driver, 'exit');
    assert.equal(exit, 0, 'Coexistence scenario failed');
  });
});
console.log(JSON.stringify({ peerPipesResponsive: 2, peerProfilesRemoved: 2 }));
