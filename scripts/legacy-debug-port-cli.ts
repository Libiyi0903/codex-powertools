import { relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createAssistant } from './desktop-plugin-runtime.ts';

async function run(port: number) {
  const app = await createAssistant({ port });
  const stop = new AbortController();
  const signal = stop.signal;
  const finish = () => stop.abort();
  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
  process.stdin.once('data', finish);
  process.stdin.once('end', finish);
  process.stdin.resume();
  try {
    await app.start();
    console.log('助手已连接。打开本地会话，可查看上下文、速度与剩余额度。按回车停止助手。');
    let previous = '';
    let failures = 0;
    while (!signal.aborted) {
      try {
        const result = await app.update();
        if (result !== 'unchanged') {
          console.log({
            updated: '热更新已生效。', kept: '新版预检失败，保留原版本。',
            'rolled-back': '新版挂载失败，已恢复原版本。', incomplete: '更新文件不完整，继续使用当前版本。',
          }[result]);
        }
        const snapshot = await app.tick();
        failures = 0;
        const summary = JSON.stringify(snapshot);
        if (summary !== previous) console.log(summary);
        previous = summary;
      } catch {
        if (!signal.aborted && ++failures >= 3) throw new Error('Desktop not responding');
      }
      await wait(850, undefined, { signal }).catch(() => {});
    }
  } finally {
    process.stdin.pause();
    process.stdin.off('data', finish);
    process.stdin.off('end', finish);
    process.off('SIGINT', finish);
    process.off('SIGTERM', finish);
    await app.stop();
    console.log('助手已停止。若客户端仍在运行，请从托盘完全退出它以关闭本机调试。');
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === 'check-thread') {
      const id = process.env.CODEX_THREAD_ID;
      if (!id) throw new Error('Thread required');
      const { resolveThread } = await import('../src/adapters/local-session/thread-index.ts');
      const result = await resolveThread(id);
      const cwdMatches = result.state === 'bound' && relative(process.cwd(), result.workspace.cwd) === '';
      console.log(JSON.stringify({ state: result.state, cwdMatches }));
      if (!cwdMatches) process.exitCode = 1;
    } else if (process.argv[2] === 'run' && /^\d{4,5}$/.test(process.env.POWERTOOLS_VERIFIED_PORT ?? '')) {
      const port = Number(process.env.POWERTOOLS_VERIFIED_PORT);
      delete process.env.POWERTOOLS_VERIFIED_PORT;
      await run(port);
    } else {
      console.error('请通过 scripts/launchers/Start-LegacyDebugPort.cmd 启动兼容测试实例。');
      process.exitCode = 2;
    }
  } catch {
    // Raw exceptions can contain private paths, target IDs and debugging URLs.
    console.error(process.argv[2] === 'check-thread'
      ? '需要在含 CODEX_THREAD_ID 的当前 Codex 会话中验证。'
      : '助手未能连接到已核验的本机实例。请检查启动状态。');
    process.exitCode = 1;
  }
}
