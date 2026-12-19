import { readFile, writeFile } from 'node:fs/promises';
import { MetricAccumulator } from '../src/metrics.ts';
import { mountMetrics } from '../src/metrics-ui.ts';
import { metricsStyle } from '../src/metrics-style.ts';
import { positionMetrics, overlapsNative } from '../src/placement.ts';
import { createQuotaUI } from '../src/quota-ui.ts';
import { describeQuota } from '../src/quota-display.ts';
import { mountGit } from '../src/git-ui.ts';
import { gitStyle } from '../src/git-style.ts';
import { exampleRows, threadA } from '../test/fixtures.ts';

const template = await readFile(new URL('./preview.html', import.meta.url), 'utf8');
const sample = new MetricAccumulator(threadA);
const empty = sample.snapshot();
for (const row of exampleRows()) sample.add(row);
// Expose the sample's buttons only to the preview switches. No desktop hooks.
const contents = template.replace('/* widget */', () => [
  'const example = ' + JSON.stringify(sample.snapshot()) + ', empty = ' + JSON.stringify(empty) + ';',
  'const css = ' + JSON.stringify(metricsStyle) + ';',
  'const gitCSS = ' + JSON.stringify(gitStyle) + ';',
  mountGit.toString().replace("mode: 'closed'", "mode: 'open'"),
  mountMetrics.toString().replace("mode: 'closed'", "mode: 'open'"),
  createQuotaUI.toString(),
  describeQuota.toString(),
  positionMetrics.toString(),
  overlapsNative.toString(),
].join('\n'));
// Keep the already shared P4 URL usable with the updated layout.
for (const name of ['p4-preview', 'p5-preview']) await writeFile(new URL('../docs/' + name + '.html', import.meta.url), contents);
console.log('已同步生成 P4 与 P5 离线交互预览，仅使用模拟数据。');
