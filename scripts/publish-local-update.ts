import { setTimeout as wait } from 'node:timers/promises';
import { IsolatedSource, project, releases, WatchInterrupted } from './local-release-store.ts';
import { watchBranch } from './watch-branch.ts';
import { checkInputs, localChecks, runLocalCheck, watchControl, type CheckFailure } from './watch-local-updates.ts';

const builds = releases();
const background = process.argv[2] === '--watch-connected';
const watch = background || process.argv[2] === '--watch';
const control = watchControl();
const [run = '', token = ''] = process.argv.slice(3);
const gate = () => background ? control.gate(run, token) : control.gate();
const checkFailed = new Error('Check failed');
let previous = '', failedInputs = '', reported = '', renewed = 0;
let failure: CheckFailure | undefined;

async function report(phase: string) {
  if (!background) {
    if (watch && phase !== reported) {
      if (phase === 'branch-paused') console.log('自动热更新已暂停，等待工作区切回 biyi 分支。');
      else if (reported === 'branch-paused') console.log('已恢复 biyi 分支监听。');
      if (phase === 'isolated-source') console.error('检测到桌面测试代码，已暂停发布。请使用独立的测试目录和客户端。');
      if (phase === 'rejected') console.error('当前源码已被宿主拒绝，等待源码变更或手动重试。');
    }
    reported = phase;
    return true;
  }
  if (reported === phase && Date.now() - renewed < 7000) return true;
  if (!await control.report(run, token, phase, failure)) return false;
  reported = phase;
  renewed = Date.now();
  return true;
}

async function check(args: readonly string[]) {
  // Keep the Windows owner visible to the Ubuntu publisher during long test
  // runs. Drain the last heartbeat before writing a final phase.
  let heartbeat = Promise.resolve();
  const timer = background ? setInterval(() => {
    heartbeat = heartbeat.then(async () => {
      if (await gate() === 'active') await report('checking');
    }).catch(() => {});
  }, 8000) : undefined;
  try {
    failure = await runLocalCheck(project, args, background ? 'watch' : 'inherit');
  } finally {
    clearInterval(timer);
    await heartbeat;
  }
  if (failure) {
    if (watch && await gate() !== 'active') throw new WatchInterrupted();
    throw checkFailed;
  }
}

// Content polling tolerates atomic editor saves on Windows. Never publish a
// partial save or a revision that changed while static checks were running.
if (watch) console.log('正在监视本项目 src 下的插件源码、样式和模板。仅在 biyi 分支自动检查并发布，Ctrl+C 停止。');
do {
  if (watch && previous) await wait(750);
  try {
    const mode = watch ? await gate() : 'active';
    if (mode === 'stop') break;
    if (mode !== 'active') {
      if (mode === 'branch-paused') previous = failedInputs = '';
      await report(mode === 'wait' ? 'paused' : mode);
      if (!previous) await wait(1000);
      continue;
    }
    const branch = watch && watchBranch(project);
    async function beforeReady() {
      if (!branch || await gate() !== 'active' || branch !== watchBranch(project)) throw new WatchInterrupted();
    }
    const hash = await builds.fingerprint(true);
    if (watch && builds.rejectedSource(hash) && !await builds.alreadyPublished(hash)) {
      previous = hash;
      failedInputs = '';
      await report('rejected');
      continue;
    }
    if (watch && hash === previous && (!failedInputs || failedInputs === await checkInputs())) {
      // A successful manual recheck can publish these same bytes without
      // changing any input. Verify the complete candidate before clearing.
      if (failedInputs && await builds.alreadyPublished(hash)) failedInputs = '';
      await report(failedInputs ? 'check-failed' : 'watching');
      continue;
    }
    if (watch) {
      // On startup compare against the published payload, not the editor buffer.
      if (await builds.skipAutomaticPublish(hash)) {
        previous = hash;
        failedInputs = '';
        await report('watching');
        continue;
      }
      await wait(600);
      if (hash !== await builds.fingerprint() || await gate() !== 'active') continue;
      if (!await report('checking')) continue;
      failedInputs = await checkInputs();
      // The branch or connection may have changed during heartbeat retries.
      await beforeReady();
    }
    previous = hash;
    const [types, tests] = localChecks();
    await check(types);
    if (watch && (hash !== await builds.fingerprint() || await gate() !== 'active')) {
      previous = '';
      continue;
    }
    await check(tests);
    if (watch) {
      if (await gate() !== 'active' || failedInputs !== await checkInputs()) {
        previous = '';
        continue;
      }
      failedInputs = '';
      if (await builds.skipAutomaticPublish(hash)) continue;
    }
    const key = await builds.publish(hash, watch ? beforeReady : undefined);
    console.log('本地版本 ' + key.slice(0, 10) + ' 已发布。运行中的助手将验证并切换，可用 npm.cmd run status 核对。');
    await report('watching');
  } catch (error) {
    if (error instanceof IsolatedSource) {
      previous = failedInputs = '';
      if (!watch) {
        console.error('检测到桌面测试代码，未发布。请使用独立的测试目录和客户端。');
        process.exitCode = 1;
      } else {
        await report('isolated-source');
        await wait(1000);
      }
      continue;
    }
    if (error instanceof WatchInterrupted) {
      previous = failedInputs = '';
      continue;
    }
    console.error('未发布本次变更。请检查测试结果或保存状态，当前客户端不受影响。');
    if (!watch) process.exitCode = 1;
    else {
      if (error !== checkFailed) previous = failedInputs = '';
      await report(error === checkFailed ? 'check-failed' : 'watch-error');
      await wait(1000);
    }
  }
} while (watch);
