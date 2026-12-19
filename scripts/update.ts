import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { project, releases } from './releases.ts';

const builds = releases();
const watch = process.argv[2] === '--watch';
let previous = '';

function check(...args: string[]) {
  const run = spawnSync(process.execPath, args, { cwd: project, stdio: 'inherit', windowsHide: true });
  if (run.status !== 0) throw new Error('Check failed');
}

// Content polling tolerates atomic editor saves on Windows. Never publish a
// partial save or a revision that changed while static checks were running.
do {
  try {
    const hash = await builds.fingerprint();
    if (watch && !previous) {
      console.log('正在监视本项目 src 下的 TypeScript 文件。保存后自动检查并发布，Ctrl+C 停止。');
      previous = hash;
    }
    if (hash !== previous) {
      if (watch) {
        await wait(600);
        if (hash !== await builds.fingerprint()) continue;
      }
      previous = hash;
      check(join(project, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit');
      check('--test', 'p0/*.test.mjs', 'test/*.test.ts');
      const key = await builds.publish(hash);
      console.log('本地版本 ' + key.slice(0, 10) + ' 已发布。运行中的助手将验证并切换，可用 P5-Status.cmd 核对。');
    }
  } catch {
    console.error('未发布本次变更。请检查测试结果或保存状态，当前客户端不受影响。');
    if (!watch) process.exitCode = 1;
  }
  if (watch) await wait(1000);
} while (watch);
