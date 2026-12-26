import type { LocalBucket, LocalSummary, LocalTotals, ProjectStats } from '../../contracts/local-usage.ts';
import { createDom } from '../shell/dom.ts';
import { segmentedControl } from '../shell/segmented-control.ts';

type Metric = 'tokens' | 'requests' | 'cost';
type ChartTools = {
  format(n: number): string;
  compact(n: number): string;
  money(n: number | null): string;
  cacheHit(input: number, cached: number): { percent: number | null; text: string };
  timeAxis(summary: LocalSummary, cls: string, segments: number): HTMLElement;
  interval(bucket: LocalBucket): string;
  addCell(grid: HTMLElement, css: string, text: string, readout: HTMLElement): HTMLButtonElement;
  clearReadoutOnLeave(grid: HTMLElement, readout: HTMLElement): void;
};

// The overview instance belongs to one open dashboard and one account.
// Keep just selection keys across snapshots, never a row, rank or old totals.
export function createUsageBreakdown(tools: ChartTools) {
  const { el, box, span, svg } = createDom();
  const { format, compact, money, cacheHit, timeAxis, interval, addCell, clearReadoutOnLeave } = tools;
  const node = box('usage-breakdown');
  const metrics = { tokens: 'Token', requests: '请求', cost: '费用' };
  let metric: Metric = 'tokens';
  let allProjects = false;
  const openProjects = new Set<ProjectStats['project']>();
  const openModels = new Set<string>();
  function disclosure<T>(button: HTMLButtonElement, details: HTMLElement, open: Set<T>, key: T) {
    function sync() {
      details.hidden = !open.has(key);
      button.setAttribute('aria-expanded', String(!details.hidden));
    }
    button.onclick = () => {
      if (open.has(key)) open.delete(key);
      else open.add(key);
      sync();
    };
    sync();
  }
  const color = (index: number) => ['#4773e6', '#16a18c', '#ed9947', '#9667de', '#df6482', '#389dcb'][index]
    ?? 'hsl(' + Math.round(index * 137.508 % 360) + ' 55% 53%)';
  const title = (text: string) => el('h2', 'fill', text);
  const full = (row: LocalTotals, key: Metric) => key === 'cost' ? money(row.cost) + ' · 已定价 ' +
    format(row.priced) + ' / ' + format(row.requests) + ' 次' :
    key === 'tokens' ? format(row.tokens) + ' Token' : format(row.requests) + ' 次请求';
  const value = (row: LocalTotals, key: Metric) => key === 'cost' ? money(row.cost) :
    key === 'requests' ? format(row.requests) : compact(row.tokens);
  function share(part: number | null, total: number | null) {
    if (part === null || !total) return '—';
    const percent = part / total * 100;
    return percent > 0 && percent < .05 ? '<0.1%' : part < total && percent > 99.95 ? '>99.9%' : percent.toFixed(1) + '%';
  }
  function shareLabel(part: number | null, total: number | null) {
    return span(share(part, total), part === null || !total ? 'split-share missing-value' : 'split-share');
  }
  function label(text: string, index: number) {
    const name = span(text, 'split-name');
    name.title = text;
    name.style.setProperty('--series', color(index));
    return name;
  }
  function amount(row: LocalTotals, key: Metric) {
    const result = span(value(row, key), row[key] === null ? 'split-amount missing-value' : 'split-amount');
    result.title = full(row, key);
    if (key === 'cost' && row.priced && row.priced < row.requests) {
      result.append(span('*', 'partial-cost'));
      result.title += ' · * 仅含已定价请求';
    }
    return result;
  }
  function coverage(s: LocalSummary) {
    return s.priced < s.requests ? '已定价 ' + format(s.priced) + ' / ' + format(s.requests) + ' 次' : 'API 估算';
  }

  type Slice = { name: string; row: LocalTotals; index: number; select(): void };
  function donut(s: LocalSummary, key: Metric, items: Slice[]) {
    const total = s[key], unit = key === 'cost' ? '费用 (USD)' : metrics[key];
    const chart = svg('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' });
    const track = { cx: 50, cy: 50, r: 46, fill: 'none', 'stroke-width': 7, pathLength: 100 };
    chart.append(svg('circle', { ...track, stroke: 'var(--empty)' }));
    let offset = 0;
    const slices = items.filter(item => item.row[key]);
    if (total) for (const { name, row, index, select } of slices) {
      const length = row[key]! * 100 / total;
      const gap = slices.length === 1 ? 0 : Math.min(.45, length / 4);
      const segment = svg('circle', { ...track, stroke: color(index), transform: 'rotate(-90 50 50)',
        'stroke-dasharray': (length - gap) + ' 100', 'stroke-dashoffset': -offset - gap / 2 });
      const tip = svg('title', {});
      tip.textContent = name + ' · ' + full(row, key) + ' · ' + share(row[key], total);
      segment.append(tip);
      segment.onclick = select;
      chart.append(segment);
      offset += length;
    }
    const text = value(s, key);
    const center = box('split-center', el('strong', total === null ? 'missing-value' : '', text), span(unit));
    center.style.setProperty('--digits', String(Math.max(7, text.length)));
    const ring = box('split-donut', chart, center);
    ring.title = full(s, key);
    return ring;
  }

  function modelTable(s: LocalSummary) {
    const columns = ['模型', '请求次数', 'Token', '缓存命中', '费用', '平均首 Token', '平均速度', '滚动峰值'];
    const head = el('tr');
    for (const name of columns) head.append(el('th', '', name));
    const body = el('tbody');
    const table = el('table', 'model-table', el('thead', '', head), body);
    table.setAttribute('aria-label', '模型数据');
    const buttons = new Map<string, HTMLButtonElement>();
    const speed = (n: number | null) => n === null ? null : '≈' + (n > 0 && n < .1 ? '<0.1' : n.toFixed(1)) + ' tok/s';
    for (const [index, m] of s.modelStats.entries()) {
      const toggle = el('button', 'split-toggle', label(m.model, index));
      const { percent: hit, text } = cacheHit(m.input, m.cache);
      const cache = span(text, hit === null ? 'missing-value' : hit >= 75 ? 'high-hit' : '');
      cache.title = format(m.cache) + ' 缓存读取 / ' + format(m.input) + ' 输入';
      const latency = m.firstTokenMs === null ? null : m.firstTokenMs < 1000 ?
        Math.round(m.firstTokenMs) + ' ms' : (Math.round(m.firstTokenMs / 10) / 100).toFixed(2) + ' 秒';
      const row = el('tr', 'model-row', el('th', '', toggle));
      const cells = [amount(m, 'requests'), amount(m, 'tokens'), cache, amount(m, 'cost'),
        latency, speed(m.avgSpeed), speed(m.peakSpeed)];
      for (const [i, content] of cells.entries()) {
        const cell = el('td', content === null ? 'missing-value' : '', content ?? '—');
        cell.dataset.label = columns[i + 1]!;
        row.append(cell);
      }
      const info = box('model-details',
        span('输入 ' + format(m.input)), span('其中缓存 ' + format(m.cache)), span('输出 ' + format(m.output)),
        span('已定价 ' + format(m.priced) + ' / ' + format(m.requests) + ' 次'));
      if (m.firstTokenSamples) info.append(span('首 Token 样本 ' + format(m.firstTokenSamples) + ' 轮'));
      if (m.speedSamples) info.append(span('速度样本 ' + format(m.speedSamples) + ' 段'));
      if (m.firstTokenSamples || m.speedSamples) info.append(span('计时只取所选周期内已完成且能确定单一模型的轮次。'));
      if (m.speedSamples) {
        info.append(span('平均速度按正文 Token 总数除以回复片段总时长估算。'));
        if (m.speedSamples === 1) info.append(span('仅有一段时，滚动峰值暂用该段速度。'));
        else info.append(span('滚动峰值取各会话内最近 2 至 5 段速度按时长加权的中位数的最高值。'));
      }
      const detail = el('td', '', info);
      detail.colSpan = columns.length;
      const expanded = el('tr', 'model-detail', detail);
      disclosure(toggle, expanded, openModels, m.model);
      buttons.set(m.model, toggle);
      body.append(row, expanded);
    }
    function select(model: string) {
      const button = buttons.get(model)!;
      if (button.getAttribute('aria-expanded') === 'false') button.click();
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'center' });
    }
    return { card: el('section', 'card model-data', title('模型数据'), table), select };
  }

  function distribution(s: LocalSummary, key: 'tokens' | 'cost', select: (model: string) => void) {
    const legend = box('split-legend');
    const items = s.modelStats.map((m, index) => {
      const button = el('button', 'split-item', label(m.model, index), amount(m, key),
        shareLabel(m[key], s[key]));
      button.title = m.model + ' · ' + full(m, key) + ' · 查看模型数据';
      button.onclick = () => select(m.model);
      legend.append(button);
      return { name: m.model, row: m, index, select: () => select(m.model) };
    });
    const header = box('row', title(key === 'tokens' ? 'Token 分布' : '费用分布'));
    if (key === 'cost') header.append(span(coverage(s), 'muted'));
    return el('section', 'card distribution', header, box('split-chart', donut(s, key, items), legend));
  }

  function projectCard(s: LocalSummary) {
    const controls = segmentedControl('目录用量指标', metrics, key => { metric = key; draw(); });
    const chart = box('split-chart'), list = box('project-list');
    const modelColors = new Map(s.modelStats.map((m, i) => [m.model, i]));
    const buttons = new Map<ProjectStats['project'], HTMLButtonElement>();
    function count(row: LocalTotals, key: 'tokens' | 'requests', cls = '') {
      const result = span(value(row, key) + (key === 'tokens' ? ' Token' : ' 次'), cls);
      result.title = full(row, key);
      return result;
    }
    function projectRow(p: ProjectStats, index: number) {
      const name = p.project ?? '未归属';
      const secondary = metric === 'requests' ? 'tokens' : 'requests';
      const button = el('button', 'project-toggle split-toggle', label(name, index),
        shareLabel(p[metric], s[metric]), amount(p, metric), count(p, secondary, 'split-secondary'));
      button.title = name + ' · ' + full(p, metric) + ' · 查看模型用量';
      const details = box('project-models');
      for (const m of p.models) details.append(box('project-model', label(m.model, modelColors.get(m.model)!),
        count(m, 'requests'), amount(m, 'tokens'), amount(m, 'cost')));
      disclosure(button, details, openProjects, p.project);
      buttons.set(p.project, button);
      const rail = box('project-rail'), readout = box('heat-tip project-readout');
      const peak = Math.max(0, ...p.buckets.map(b => b?.[metric] ?? 0));
      for (const [i, b] of p.buckets.entries()) {
        const text = name + ' · ' + interval(s.points[i]!) + ' · ' + (!b ? '无观测' :
          metric === 'cost' && b.cost === null ? '未定价' : full(b, metric));
        const cell = addCell(rail, 'heat-cell', text, readout);
        const n = b?.[metric];
        if (b) cell.dataset.state = n === null ? 'unpriced' :
          metric === 'cost' && b.priced < b.requests ? 'partial' : 'known';
        if (n && peak) cell.dataset.level = String(Math.ceil(n / peak * 4));
      }
      clearReadoutOnLeave(rail, readout);
      return box('project-row', button, rail, readout, details);
    }
    function draw() {
      controls.set(metric);
      buttons.clear();
      list.replaceChildren();
      const items = s.projects.map((row, index) => ({ row, index }))
        .sort((a, b) => (b.row[metric] ?? -1) - (a.row[metric] ?? -1));
      const limit = 6;
      const slices = items.map(({ row, index }, i) => {
        if (allProjects || i < limit) list.append(projectRow(row, index));
        return { name: row.project ?? '未归属', index, row, select() {
          if (!buttons.has(row.project)) { allProjects = true; draw(); }
          const button = buttons.get(row.project)!;
          button.click();
          button.focus();
        } };
      });
      list.append(timeAxis(s, 'project-axis', 2));
      if (items.length > limit) {
        const more = el('button', 'more', allProjects ? '收起目录' : '展开全部 ' + format(items.length) + ' 个目录');
        more.setAttribute('aria-expanded', String(allProjects));
        more.onclick = () => { allProjects = !allProjects; draw(); list.querySelector<HTMLButtonElement>('.more')!.focus(); };
        list.append(more);
      }
      const total = box('project-total', donut(s, metric, slices));
      if (metric === 'cost') total.append(span(coverage(s), 'muted'));
      chart.replaceChildren(total, list);
    }
    draw();
    return el('section', 'card project-usage', box('row', title('按工作目录统计'), controls.node), chart);
  }

  function render(s?: LocalSummary) {
    node.replaceChildren();
    node.hidden = !s?.modelStats?.length || !s.projects?.length;
    if (!s || node.hidden) return;
    const table = modelTable(s);
    node.append(box('distributions', distribution(s, 'tokens', table.select), distribution(s, 'cost', table.select)),
      projectCard(s), table.card);
  }
  return { node, render };
}
