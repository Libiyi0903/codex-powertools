import { spawnSync } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { project, releases } from './releases.ts';
import { watchControl } from './watch.ts';

const builds = releases();
const background = process.argv[2] === '--watch-connected';
const watch = background || process.argv[2] === '--watch';
const control = watchControl();
const [run = '', token = ''] = process.argv.slice(3);
const gate = () => background ? control.gate(run, token) : 'active';
let previous = '', failedInputs = '', reported = '', renewed = 0;

async function report(phase: string) {
  if (!background || (reported === phase && Date.now() - renewed < 7000)) return;
  await control.report(run, token, phase);
  reported = phase;
  renewed = Date.now();
}

// A failing test can be fixed without touching a plugin file. Retry that
// revision when a check input changes, never in a tight failure loop.
async function checkInputs() {
  const paths = ['tsconfig.json'];
  for (const folder of ['scripts', 'test', 'p0']) {
    for (const name of await readdir(join(project, folder))) {
      if (/\.(ts|mjs|ps1)$/.test(name)) paths.push(join(folder, name));
    }
  }
  return JSON.stringify(await Promise.all(paths.sort().map(async path =>
    [path, (await stat(join(project, path))).mtimeMs])));
}

async function alreadyPublished(hash: string) {
  const key = await builds.request();
  return !!key && key.startsWith(hash + '-') && !!await builds.resolve(key);
}

function check(...args: string[]) {
  const run = spawnSync(process.execPath, args, { cwd: project, stdio: 'inherit', windowsHide: true });
  if (run.status !== 0) throw new Error('Check failed');
}

// Content polling tolerates atomic editor saves on Windows. Never publish a
// partial save or a revision that changed while static checks were running.
if (watch) console.log('正在监视本项目 src 下的 TypeScript 文件。保存后自动检查并发布，Ctrl+C 停止。');
do {
  if (watch && previous) await wait(750);
  try {
    const mode = await gate();
    if (mode === 'stop') break;
    if (mode === 'wait') {
      await report('paused');
      if (!previous) await wait(1000);
      continue;
    }
    const hash = await builds.fingerprint();
    if (watch && hash === previous && (!failedInputs || failedInputs === await checkInputs())) {
      await report(failedInputs ? 'check-failed' : 'watching');
      continue;
    }
    if (watch) {
      // On startup compare against the published payload, not the editor buffer.
      if (await alreadyPublished(hash)) {
        previous = hash;
        failedInputs = '';
        await report('watching');
        continue;
      }
      await wait(600);
      if (hash !== await builds.fingerprint() || await gate() !== 'active') continue;
      await report('checking');
      failedInputs = await checkInputs();
    }
    previous = hash;
    check(join(project, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit');
    if (watch && (hash !== await builds.fingerprint() || await gate() !== 'active')) {
      previous = '';
      continue;
    }
    check('--test', 'p0/*.test.mjs', 'test/*.test.ts');
    if (watch) {
      if (await gate() !== 'active' || failedInputs !== await checkInputs()) {
        previous = '';
        continue;
      }
      failedInputs = '';
      if (await alreadyPublished(hash)) continue;
    }
    const key = await builds.publish(hash);
    console.log('本地版本 ' + key.slice(0, 10) + ' 已发布。运行中的助手将验证并切换，可用 P5-Status.cmd 核对。');
    await report('watching');
  } catch {
    console.error('未发布本次变更。请检查测试结果或保存状态，当前客户端不受影响。');
    if (!watch) process.exitCode = 1;
    else {
      await report('check-failed').catch(() => {});
      await wait(1000);
    }
  }
} while (watch);
