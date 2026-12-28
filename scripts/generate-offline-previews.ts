import { createDom } from '../src/frontend/shell/dom.ts';
import { metricsStyle, metricsTemplate, gitStyle } from '../src/adapters/desktop/desktop-ui-assets.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { MetricAccumulator } from '../src/backend/metrics/metrics-model.ts';
import { mountMetrics } from '../src/frontend/metrics/metrics-panel.ts';
import { positionMetrics, overlapsNative } from '../src/frontend/shell/composer-toolbar-placement.ts';
import { createQuotaUI } from '../src/frontend/quota/quota-panel.ts';
import { describeQuota } from '../src/frontend/quota/quota-display.ts';
import { mountGit } from '../src/frontend/git/branch-menu.ts';
import { exampleRows, threadA } from '../tests/fixtures/metrics-fixtures.ts';
import { bridgeScript } from '../src/adapters/desktop/desktop-page-bridge.ts';
import { resetStatistics } from '../src/backend/reset-radar/radar-controller.ts';
import type { LocalDataset } from '../src/contracts/local-usage.ts';

// The README offers each HTML file as a standalone download.
const notice = '<!--\n' + (await readFile(new URL('../LICENSE', import.meta.url), 'utf8')).trim() + '\n-->\n';
const template = await readFile(new URL('../src/resource/preview-templates/composer-panel.html', import.meta.url), 'utf8');
const sample = new MetricAccumulator(threadA);
const empty = sample.snapshot();
for (const row of exampleRows()) sample.add(row);
// Expose the sample's buttons only to the preview switches. No desktop hooks.
const contents = template.replace('/* widget */', () => [
  'const example = ' + JSON.stringify(sample.snapshot()) + ', empty = ' + JSON.stringify(empty) + ';',
  'const css = ' + JSON.stringify(metricsStyle) + ';',
  'const metricsTemplate = ' + JSON.stringify(metricsTemplate) + ';',
  'const gitCSS = ' + JSON.stringify(gitStyle) + ';',
  createDom.toString(),
  mountGit.toString().replace("mode: 'closed'", "mode: 'open'"),
  mountMetrics.toString().replace("mode: 'closed'", "mode: 'open'"),
  createQuotaUI.toString(),
  describeQuota.toString(),
  positionMetrics.toString(),
  overlapsNative.toString(),
// Node leaves whitespace where it erases TypeScript-only declarations.
].join('\n').replace(/^[ \t]+$/gm, '')) + notice;
const overviewOnly = process.argv.includes('--overview-only');
const trackerTest = process.argv.includes('--tracker-test');
const localOnly = trackerTest || process.argv.includes('--local-overview-only');
if (!localOnly && !overviewOnly) {
  await writeFile(new URL('../src/resource/previews/composer-panel.html', import.meta.url), contents);
}
// Exercise the production aggregator without opening a session file or SQLite.
// Embed only totals and bins in the offline demo, never a list of requests.
async function localExample() {
  // Match preview Chromium's local-day boundaries on CI and developer hosts.
  process.env.TZ = 'Asia/Shanghai';
  const { summarizeLocal } = await import('../src/backend/overview/local-usage-model.ts');
  const now = Date.parse('2026-12-21T19:45:00+08:00');
  const day = 86_400_000, hour = 3_600_000;
  const sample: LocalDataset = { responses: [], turns: [], partial: false };
  const astra = 'gpt-6.3-astra', luna = 'gpt-6-luna';
  const projects = ['Aurora Web', 'Aurora Web', '移动工作台', 'Aurora Web', 'Data Studio'];
  for (let d = 0; d < 30; d++) {
    // Include a gap, one unpriced day, and records before today's midnight
    // still inside the rolling 24h window.
    const hours = [18, 15, 7, 4, 0, 11, 16][d] ?? 2 + (d * 7) % 17;
    for (let h = d === 1 ? -1 : 0; h < hours; h++) {
      const at = now - day * d - hour * h - 60_000;
      const model = d === 5 ? 'custom' : (d + h) % 4 ? astra : luna;
      const count = ((h * 7 + d * 5 + 15) % 15) + 2;
      for (let i = 0; i < count; i++) {
        sample.responses.push({
          at: at - i * 2000, model, project: projects[(d + h) % projects.length],
          input: 12000 + count * 1500, cache: count * 900,
          writes: 0, output: 200 + i * 25, compaction: i === 13, child: i % 5 === 1, guardian: i === 14,
        });
      }
      const failed = d === 1 && h === 3;
      sample.turns.push({ at, status: failed ? 'failed' : h === 9 && d % 2 ? 'interrupted' : 'completed',
        deliveryGroup: 1, firstTokenMs: 680 + count * (model === luna ? 90 : 180),
        deliveries: [{ tokens: 85 + count * 5, durationMs: 1180 + (d % 5) * 250 + (model === luna ? 0 : 700) }],
        model: failed ? null : model, durationMs: 6100 + count * 2100, error: failed ? '服务繁忙' : null });
    }
  }
  return summarizeLocal(sample, now, now + 5 * day);
}
const localSample = overviewOnly ? null : await localExample();
const tracker = await readFile(new URL('../src/resource/preview-templates/usage-overview-and-reset-radar.html', import.meta.url), 'utf8');
const native = template.slice(template.indexOf('<div class="native">'), template.indexOf('</section>'));
const styles = template.slice(template.indexOf(':root'), template.indexOf('header,.brand')) +
  template.slice(template.indexOf('.composer{'), template.indexOf('footer{color:'));
// The fixture exposes shadow roots for geometry checks only. No desktop
// connection, actual session, account, credentials or public fetch is used.
const html = tracker.replace('/* composer-style */', () => styles)
  .replace('<!-- composer -->', () => native)
  .replace('/* fixtures */', () => 'const example = ' + JSON.stringify(sample.snapshot()) +
    ', threadId = ' + JSON.stringify(threadA) + ', localSample = ' + JSON.stringify(localSample) + ';\n' + resetStatistics.toString())
  .replace('/* bridge */', () => bridgeScript(8000).replaceAll("mode: 'closed'", "mode: 'open'"))
  .replace(/^[ \t]+$/gm, '') + notice;
// Keep the workspace regression run separate from previously captured evidence.
const folder = trackerTest ? 'tracker' : localOnly ? 'local-overview' :
  process.argv.includes('--isolated') ? 'local-overview/workspace' : 'powertools-overview';
const output = new URL(overviewOnly || localOnly ? '../output/' + folder + '/index.html' :
  '../src/resource/previews/usage-overview-and-reset-radar.html', import.meta.url);
if (overviewOnly || localOnly) await mkdir(new URL('.', output), { recursive: true });
await writeFile(output, html);
console.log('已生成离线交互预览，仅使用模拟数据。');
