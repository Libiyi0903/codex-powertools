import { github } from './github.ts';
import { repository } from './package.ts';
import { promotion } from './workflow.ts';

// Maintainer/Codex entry point only. The Windows package excludes scripts/release.
export function dispatchRequest(args: string[]) {
  if (args.length !== 3 || args[2] !== '--confirm') {
    throw new Error('Expected an approved beta tag, stable version and explicit --confirm');
  }
  const { beta, stable } = promotion(args[0]!, args[1]!);
  return { ref: 'main', inputs: { beta_tag: beta, stable_version: stable, confirm: true } };
}

if (import.meta.main) {
  const request = dispatchRequest(process.argv.slice(2));
  const api = github(process.env.GH_TOKEN ?? '');
  await api.post('/actions/workflows/windows-release.yml/dispatches', request);
  console.log('已提交发布请求。请核对工作流结果及最终文件 https://github.com/' + repository + '/actions/workflows/windows-release.yml');
}
