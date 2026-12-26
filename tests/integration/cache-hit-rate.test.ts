import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import { createUsageBreakdown } from '../../src/frontend/overview/usage-breakdown.ts';
import { mountOverview } from '../../src/frontend/overview/usage-overview.ts';
import { createDom } from '../../src/frontend/shell/dom.ts';
import { dashboardControls } from '../../src/frontend/shell/dashboard-controls.ts';
import { segmentedControl } from '../../src/frontend/shell/segmented-control.ts';
import { threadA } from '../fixtures/metrics-fixtures.ts';

test('several reply fragments can share one cache reading without duplicating usage totals', () => {
  const sequence = [18000, 0, 0].map((cache, seq) => ({
    seq, at: 1000 + seq * 30000, id: 'response-' + seq, input: 20000, cache,
    model: 'gpt-6-luna', project: '示例目录',
  }));
  const metrics = new MetricAccumulator(threadA);
  const responses = sequence.map(({ at, input, cache, model, project }) => ({
    at, input, cache, model, project, writes: 0, output: 120,
    child: false, compaction: false, guardian: false,
  }));
  const overview = summarizeLocal({ responses, turns: [], partial: false }, 100000).ranges['24h']!;
  metrics.add({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } });
  metrics.add({ type: 'turn_context', payload: { turn_id: 'turn', model: 'gpt-6-luna' } });
  for (const s of sequence) {
    if (s.seq === 1) for (let i = 1; i <= 3; i++) {
      metrics.add({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn',
        item: { type: 'AgentMessage', id: 'chunk-' + i }, content_token_count: 40,
        started_at_ms: i * 1000, completed_at_ms: i * 1000 + 900 } });
    }
    const usage = { input_tokens: s.input, cached_input_tokens: s.cache, output_tokens: 120, total_tokens: 20120 };
    const total = { input_tokens: (s.seq + 1) * 20000, cached_input_tokens: 18000,
      output_tokens: (s.seq + 1) * 120, total_tokens: (s.seq + 1) * 20120 };
    const record = { type: 'token_usage_record', payload: { turn_id: 'turn', response_id: s.id, usage,
      thread_token_usage: total, model: s.model } };
    metrics.add(record);
    metrics.add(record);
    const snapshot = { type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: usage, total_token_usage: total } } };
    metrics.add(snapshot);
    metrics.add(snapshot);
  }
  const original = metrics.snapshot();
  assert.deepEqual(original.trend.map(point => point.cache), [0, 0, 0]);
  assert.equal(original.responses, 3);
  assert.equal(overview.requests, 3);
  assert.equal(overview.tokens, 60360);
  assert.equal(overview.cache, 18000);
  assert.equal(original.total?.cached, 18000);
  assert.equal(original.total?.input, 60000);
  assert.equal(original.last?.cached, 0);
  assert.equal(original.total?.cached, overview.cache);
});

// Like the offline desktop checks, this needs a Chrome executable and Playwright.
// Use an explicit opt-in so the regular Node suite never starts a browser.
const executablePath = process.env.CACHE_HIT_RATE_BROWSER;
async function offlinePage(t: TestContext) {
  const require = createRequire(import.meta.url);
  const { chromium } = (() => {
    try { return require('playwright'); }
    catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
  })();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 900, height: 900 } });
  page.setDefaultTimeout(3000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  page.on('request', (r: { url(): string }) => errors.push(r.url()));
  return { page, errors };
}

test('overview ignores legacy cache analysis while retaining cache hits on refresh and period changes', { skip: !executablePath }, async t => {
  const { page, errors } = await offlinePage(t);
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: [
    createDom, dashboardControls, segmentedControl, createUsageBreakdown, mountOverview,
    'const overview = mountOverview(document.querySelector("main"),dashboardControls(),()=>{});',
  ].join('\n') });
  const update = async (cache: number) => {
    const at = new Date(2026, 11, 26, 12, 30).getTime();
    const response = { at, model: 'demo', project: '示例目录', input: 20000, cache, output: 100,
      child: false, compaction: false, guardian: false, writes: null };
    const view = summarizeLocal({ responses: [response], turns: [], partial: false }, at + 60000);
    // An already running worker may still return a snapshot from the previous version.
    const cacheAnalysis = { version: 1, rows: [{ ...response, kind: 'usage', hit: cache / 200, mark: null }] };
    await page.evaluate('overview.update({state:"loading"},undefined,' + JSON.stringify({ ...view, cacheAnalysis }) + ')');
  };
  const check = async (hit: string) => {
    assert.equal(await page.locator('[data-pt-cache]').count(), 0);
    assert.doesNotMatch(await page.locator('main').textContent(), /缓存分析/);
    assert.equal(await page.locator('.health + .usage-breakdown .project-usage').count(), 1);
    assert.ok((await page.locator('.metrics').innerText()).includes('缓存命中 ' + hit));
    assert.equal(await page.locator('.model-table td[data-label="缓存命中"]').innerText(), hit);
  };
  const period = page.getByLabel('用量周期');
  await update(18000);
  await period.selectOption('today');
  await check('90%');
  await period.selectOption('week');
  await check('90%');
  await update(12000);
  await check('60%');
  assert.deepEqual(errors, []);
});
