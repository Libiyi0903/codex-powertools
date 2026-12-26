import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
const executablePath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Bin/chrome.exe'),
].find(path => existsSync(path));

// 测量文字实际范围。逐月滚动窄屏日历，再按同一图表的相对坐标比较。
function measure(root, groups) {
  const errors = [], counts = {};
  const intersects = (a, b) => Math.min(a.right,b.right) - Math.max(a.left,b.left) > .5 &&
    Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top) > .5;
  for (const [container, selector] of Object.entries(groups)) {
    counts[container] = 0;
    for (const chart of root.querySelectorAll(container)) {
      const labels = [];
      for (const node of chart.querySelectorAll(selector)) {
        const name = node.textContent.trim();
        if (!name || !node.checkVisibility({ visibilityProperty:true, opacityProperty:true })) continue;
        node.scrollIntoView({ block:'center', inline:'center', behavior:'instant' });
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = node instanceof SVGElement || getComputedStyle(node).textOverflow === 'ellipsis'
          ? node.getBoundingClientRect() : range.getBoundingClientRect();
        const scroll = node.closest('.heatmap,.split-legend,.scroll') ?? root;
        if (!intersects(rect,scroll.getBoundingClientRect())) continue;
        const frame = chart.getBoundingClientRect();
        const box = { name, left:rect.left-frame.left, right:rect.right-frame.left,
          top:rect.top-frame.top, bottom:rect.bottom-frame.top };
        if (box.left < -.5 || box.top < -.5 || box.right > frame.width+.5 || box.bottom > frame.height+.5)
          errors.push([container,'outside',name]);
        for (const other of labels) if (intersects(other,box)) errors.push([container,'overlap',other.name,name]);
        labels.push(box);
        counts[container]++;
      }
    }
  }
  return { counts, errors };
}

const browser = await chromium.launch({ executablePath, headless:true, chromiumSandbox:true });
try {
  const options = { offline:true, timezoneId:'Asia/Shanghai', reducedMotion:'reduce' };
  const probe = await browser.newPage(options);
  await probe.setContent('<div style="width:40px;white-space:nowrap"><span>overflowing</span></div>' +
    '<div><span style="position:absolute">A</span><span>B</span></div>' +
    '<div style="width:60px"><span style="position:relative;left:80px">C</span></div>');
  const broken = await probe.locator('body').evaluate(measure, { div:'span' });
  assert.deepEqual(broken.errors, [['div','outside','overflowing'],['div','overlap','A','B'],['div','outside','C']]);
  console.log('Detected 3/3 deliberate defects');
  await probe.close();

  for (const width of [1440,320]) {
    const page = await browser.newPage({ ...options, viewport:{ width:1440, height:960 } });
    page.setDefaultTimeout(4000);
    await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
    await page.goto(new URL('../../src/resource/previews/usage-overview-and-reset-radar.html',import.meta.url).href);
    await page.locator('[data-codex-powertools-nav]').click();
    const panel = page.locator('[data-codex-powertools-page]');
    await page.locator('aside').evaluate(el => { el.hidden = true; });
    await page.setViewportSize({ width, height:960 });
    await page.waitForFunction(() => document.querySelector('[data-codex-powertools-page]').getBoundingClientRect().width === innerWidth);
    async function check(view, groups, expected) {
      const result = await panel.locator(view).evaluate(measure,groups);
      console.log(width,view,result);
      assert.deepEqual(result.errors,[]);
      assert.deepEqual(Object.values(result.counts),expected);
    }
    await panel.locator('.project-axis').waitFor();
    const charts = { '.dial svg':'text', '.turn-summary':'strong,span', '.heat-axis':'span', '.health-rows':'.health-label,.rail-total',
      '.turn-counts':'span', '.split-donut':'.split-center > *', '.split-legend':'.split-item > span',
      '.project-axis':'span' };
    await check('.overview', charts, [1,4,5,6,3,6,12,3]);
    await panel.getByLabel('用量周期').selectOption('month');
    await check('.overview', charts, [1,4,5,8,3,6,18,3]);
    await panel.getByRole('tab',{name:'重置雷达'}).click();
    await panel.locator('.calendar').waitFor();
    await check('.radar', { '.calendar':'.month,.weekdays span', '.legend':'span' }, [16,5]);
    await page.close();
  }
} finally { await browser.close(); }
