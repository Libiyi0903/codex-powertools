import { mountChatPort } from '../shell/chat-port.ts';
import type { EnhancementView } from '../../contracts/enhancement-view.ts';
import { createDom } from '../shell/dom.ts';
import type { Metrics, MetricsView, Portions, Trend } from '../../contracts/metrics.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { describeQuota } from '../quota/quota-display.ts';
import type { createQuotaUI } from '../quota/quota-panel.ts';

// Serialized for an isolated world. Dependencies are explicitly supplied.
// Render text through DOM APIs, never interpret rollout data as markup.
export function mountMetrics(host: HTMLElement, css: string, createQuota: typeof createQuotaUI,
    describe: typeof describeQuota, refreshQuota: () => void, template: string, notify?: () => void) {
  host.dataset.place = 'inline';
  host.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2;visibility:hidden;display:block;width:max-content;margin:0;user-select:none';
  const shadow = host.attachShadow({ mode: 'closed' });
  const controller = new AbortController();
  const { signal } = controller;
  const { el: html, box, svg } = createDom();
  const icon = () => svg('svg', { viewBox: '0 0 18 18', width: 16, height: 16, fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'aria-hidden': 'true' });
  const dot = (color: string, width: number, height: number, rx: number) => {
    const mark = svg('svg', { class: 'dot', width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
    mark.append(svg('rect', { width, height, rx, fill: 'var(--' + color + ')' }));
    return mark;
  };
  const field = (name: string) => html('span', 'field', name);
  const row = (name: string, value: string) => box('row', field(name), html('b', 'number', value));
  const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const compactTokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
  const fmt = (n?: number | null) => n == null ? '—' : number.format(n);
  function tokenAmount(tag: 'span' | 'b', cls: string, tokens?: number | null) {
    const amount = html(tag, cls, tokens == null ? '—' : compactTokens.format(tokens));
    if (tokens != null) amount.title = fmt(tokens) + ' Token';
    return amount;
  }
  type TokenField = [cls: string, tokens: number | null | undefined];
  function tokenPair(label: string, left: TokenField, right: TokenField) {
    const values = html('b', 'number');
    values.append(tokenAmount('span', ...left), ' / ', tokenAmount('span', ...right));
    return box('row', field(label), values);
  }
  const pct = (n?: number | null) => n == null ? '—' : n > 0 && n < 0.1 ? '<0.1%' :
    n < 100 && n > 99.9 ? '>99.9%' : Number(n.toFixed(1)) + '%';
  const speedValue = (n: number) => n < 0.1 ? '<0.1' : n.toFixed(1);
  const rate = (n?: number | null) => n == null ? '—' : '≈' + speedValue(n);
  const tps = (n: number | null) => n === null ? '—' : rate(n) + ' tok/s';
  const ms = (n: number | null) => n === null ? '—' : n < 1000 ? Math.round(n) + ' ms' :
    (Math.round(n / 10) / 100).toFixed(2) + ' 秒';
  function duration(n: number | null) {
    if (n === null || n < 60000) return ms(n);
    const seconds = Math.round(n / 1000);
    return fmt(Math.floor(seconds / 60)) + ' 分 ' + (seconds % 60) + ' 秒';
  }
  const ratio = (usage: Metrics['last']) => usage?.input && usage.cached !== null ? usage.cached * 100 / usage.input : null;
  const percent = (m: Metrics | null) => m?.window && m.used !== null ? m.used / m.window * 100 : null;
  const contextTone = (p: number) => p >= 95 ? 'critical' : p >= 80 ? 'warning' : 'neutral';

  const ring = icon();
  const circle = { cx: 9, cy: 9, r: 6.5, 'stroke-width': 2 };
  const arc = svg('circle', { ...circle, pathLength: 100, transform: 'rotate(-90 9 9)', 'stroke-linecap': 'butt' });
  ring.append(svg('circle', { ...circle, opacity: .2 }), arc);
  const gauge = svg('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none',
    stroke: 'currentColor', 'stroke-linecap': 'round', 'aria-hidden': 'true' });
  const needle = svg('line', { x1: 12, y1: 12.2, x2: 12, y2: 6.4, 'stroke-width': 2 });
  gauge.append(svg('circle', { cx: 12, cy: 12, r: 9.1, 'stroke-width': 2.15 }),
    svg('path', { d: 'M7.7 16.3a6.1 6.1 0 1 1 8.6 0', 'stroke-width': 1.55, opacity: .35 }),
    needle, svg('circle', { cx: 12, cy: 12.2, r: 1.5, fill: 'currentColor', stroke: 'none' }));
  // 只解析随插件打包的静态骨架，指标值仍通过 DOM API 写入。
  const layout = document.createElement('template');
  layout.innerHTML = template;
  const fragment = layout.content;
  const bar = fragment.querySelector<HTMLDivElement>('.bar')!;
  const panel = fragment.querySelector<HTMLDivElement>('.panel')!;
  const context = bar.querySelector<HTMLButtonElement>('[data-metric="context"]')!;
  const speed = bar.querySelector<HTMLButtonElement>('[data-metric="speed"]')!;
  const contextText = context.querySelector('.context-value')!;
  const speedText = speed.querySelector('span')!;
  context.prepend(ring);
  speed.prepend(gauge);
  const quota = createQuota(describe, refreshQuota);
  bar.append(quota.chip);
  const title = panel.querySelector<HTMLHeadingElement>('h2')!;
  const badge = panel.querySelector<HTMLSpanElement>('.tag')!;
  const close = panel.querySelector<HTMLButtonElement>('.close')!;
  const main = panel.querySelector<HTMLDivElement>('.main')!;
  const popover = typeof panel.showPopover === 'function';
  if (popover) panel.popover = 'manual';
  const cross = icon();
  cross.append(svg('path', { d: 'M5 5l8 8M13 5l-8 8' }));
  close.append(cross);
  close.before(quota.refresh);
  shadow.append(html('style', '', css), fragment);
  let active: HTMLButtonElement | null = null;
  let value: MetricsView = 'loading';
  let last = '';
  let expanded = false;
  const chat = notify && typeof mountChatPort === 'function' ? mountChatPort(bar,notify,hide) : undefined;
  function details(body: string) {
    const how = html('details');
    how.open = expanded;
    const summary = html('summary', '', '统计口径');
    const arrow = svg('svg', { width: 7, height: 8, viewBox: '0 0 7 8', 'aria-hidden': 'true' });
    arrow.append(svg('path', { d: 'M0 0.4 6.3 4 0 7.6Z', fill: 'currentColor' }));
    summary.prepend(arrow);
    how.append(summary, box('note', body));
    how.addEventListener('toggle', () => { if (how.isConnected) { expanded = how.open; locate(); } });
    return how;
  }

  function chart(points: Trend[], average: number | null) {
    const caption = html('span');
    const block = box('spark', box('spark-line', caption, html('span', '', '均值 ' + tps(average))));
    if (!points.length) return box('empty', '暂无有效计时片段');
    const raw = points.map(p => p.output * 1000 / p.durationMs);
    const speeds = [...raw, ...points.flatMap(p => p.speed === null ? [] : [p.speed])];
    if (average !== null) speeds.push(average);
    // A buffered fragment can arrive in milliseconds. Show its actual value
    // without flattening the rest of the chart or clipping the point.
    const top = Math.max(...speeds) * 1.08, base = Math.min(...speeds) * .72;
    const logarithmic = top / base > 12;
    if (logarithmic) block.append(box('scale-note', '速度使用对数刻度'));
    const area = box('chart');
    const plot = svg('svg', { viewBox: '0 0 256 60', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const x = (i: number) => points.length === 1 ? 128 : 5 + i * 246 / (points.length - 1);
    const speedY = (v: number) => 55 - 50 * (logarithmic ?
      Math.log(v / base) / Math.log(top / base) : (v - base) / (top - base));
    const gradient = svg('linearGradient', { id: 'speed-fill', x2: 0, y2: 1 });
    for (const offset of [0, 1]) gradient.append(svg('stop', {
      offset, 'stop-color': 'var(--speed-line)', 'stop-opacity': offset ? 0 : .19,
    }));
    plot.append(gradient);
    if (average !== null) plot.append(svg('path', { d: 'M5 ' + speedY(average) + 'h246',
      stroke: 'var(--dim)', 'stroke-dasharray': '3 3' }));
    const guide = svg('line', { y1: 3, y2: 57, stroke: 'var(--dim)', 'stroke-dasharray': '2 2' });
    plot.append(guide);
    const marks: SVGCircleElement[] = [];
    for (const key of ['speed', 'cache'] as const) {
      const color = key === 'speed' ? 'var(--speed-line)' : 'var(--cache-line)';
      let data = '', previous: number | null = null, first = -1;
      points.forEach((p, i) => {
        const sample = p[key];
        if (sample === null) { previous = null; return; }
        if (first < 0) first = i;
        const y = key === 'speed' ? speedY(sample) : 55 - sample / 2;
        // Horizontal control points keep the curve within each pair of readings.
        const mid = (x(i - 1) + x(i)) / 2;
        data += (previous === null ? 'M' : 'C' + mid + ' ' + previous + ' ' + mid + ' ' + y + ' ') + x(i) + ' ' + y;
        previous = y;
        const point = svg('circle', { cx: x(i), cy: y, fill: color, 'data-idx': i });
        if (points[i - 1]?.[key] == null && points[i + 1]?.[key] == null) {
          point.setAttribute('data-isolated', '');
        }
        marks.push(point);
      });
      if (!data) continue;
      if (key === 'speed' && first < points.length - 1) plot.append(svg('path', {
        d: data + 'V59H' + x(first) + 'Z', fill: 'url(#speed-fill)',
      }));
      plot.append(svg('path', { d: data, stroke: color, 'stroke-width': key === 'speed' ? 2 : 1.6,
        'stroke-linecap': 'round', fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    }
    // Hollow markers keep the rolling curve visible at equal readings.
    const dots = raw.map((v, i) => svg('circle', { cx: x(i), cy: speedY(v), fill: 'none',
      stroke: 'var(--sample-dot)', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke',
      'data-sample': i }));
    plot.append(...marks, ...dots);
    const speedLabel = html('span'), hitLabel = html('span'), count = html('span'), latency = html('span');
    const sampleLabel = html('span'), elapsed = html('span');
    const output = box('chart-value',
      box('spark-line legend', box('pair', dot('sample-dot', 7, 7, 3.5), sampleLabel), elapsed),
      box('spark-line legend', box('pair', dot('speed-line', 10, 3, 1.5), speedLabel),
        box('pair', dot('cache-line', 10, 3, 1.5), hitLabel)),
      box('spark-line spark-foot', count, latency));
    area.tabIndex = 0;
    area.setAttribute('role', 'slider');
    area.setAttribute('aria-label', '回复片段，左右方向键查看');
    area.setAttribute('aria-valuemin', '1');
    area.setAttribute('aria-valuemax', String(points.length));
    let selected = -1;
    function show(index: number) {
      const i = Math.min(points.length - 1, Math.max(0, index));
      if (selected === i) return;
      selected = i;
      guide.setAttribute('x1', String(x(i)));
      guide.setAttribute('x2', String(x(i)));
      guide.setAttribute('visibility', i === points.length - 1 ? 'hidden' : 'visible');
      marks.forEach(p => p.setAttribute('r', Number(p.dataset.idx) === i ? '3.2' : p.hasAttribute('data-isolated') ? '2' : '0'));
      dots.forEach((dot, index) => dot.setAttribute('r', index === i ? '4.7' : '2.4'));
      const p = points[i]!;
      caption.textContent = i === points.length - 1 ? '近 ' + points.length + ' 段' : '第 ' + (i + 1) + ' / ' + points.length + ' 段';
      sampleLabel.textContent = '本段 ' + tps(raw[i]!);
      elapsed.textContent = '用时 ' + ms(p.durationMs);
      elapsed.title = fmt(p.durationMs) + ' ms';
      speedLabel.textContent = '滚动 ' + tps(p.speed);
      hitLabel.textContent = '缓存 ' + pct(p.cache);
      count.textContent = '输出 ' + fmt(p.output);
      latency.textContent = '本轮首 Token ' + ms(p.turnFirstTokenMs);
      area.setAttribute('aria-valuenow', String(i + 1));
      area.setAttribute('aria-valuetext', [sampleLabel, elapsed, speedLabel, hitLabel, count, latency]
        .map(el => el.textContent).join('，'));
    }
    area.addEventListener('pointermove', event => {
      const b = plot.getBoundingClientRect();
      if (b.width) show(Math.round(((event.clientX - b.left) / b.width * 256 - 5) / 246 * (points.length - 1)));
    });
    area.addEventListener('pointerleave', () => show(points.length - 1));
    area.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      show(e.key === 'Home' ? 0 : e.key === 'End' ? points.length - 1 : selected + (e.key === 'ArrowLeft' ? -1 : 1));
    });
    area.append(plot);
    show(points.length - 1);
    if (points.length > 1) block.append(area);
    block.append(output);
    return block;
  }

  const groups: [keyof Portions, string][] = [
    ['messages', '消息'], ['prompt', '系统提示'], ['tools', '系统工具'],
    ['agents', '子智能体'], ['skills', '技能'], ['plugins', '插件'],
    ['mcp', 'MCP 工具'], ['rules', '规则'],
  ];
  function showContext(m: Metrics) {
    const { used, window: capacity, breakdown: parts, last: u } = m;
    if (!capacity || used === null) return;
    const track = box('ctx-track'), rows = box('ctx-rows');
    const totals = html('span', 'ctx-totals', compactTokens.format(used) + ' / ' + compactTokens.format(capacity));
    totals.title = fmt(used) + ' / ' + fmt(capacity) + ' Token';
    main.append(box('ctx-heading', html('strong', '', '已使用 ' + pct(percent(m))), totals), track, rows);

    function addLine(parent: HTMLElement, name: string, tokens: number | null, total: number,
        key: string, bar: HTMLElement) {
      const line = box('ctx-row');
      line.dataset.group = key;
      const label = html('span', 'ctx-label');
      const color = 'ctx-' + key;
      label.append(dot(color, 8, 8, parent === cache ? 4 : 3), name);
      if (tokens && total) {
        const piece = html('i');
        piece.style.background = 'var(--' + color + ')';
        piece.style.width = tokens / total * 100 + '%';
        bar.append(piece);
        function highlight(on: boolean) {
          piece.classList.toggle('highlight', on);
          line.classList.toggle('highlight', on);
        }
        for (const target of [line, piece]) {
          target.addEventListener('mouseenter', () => highlight(true));
          target.addEventListener('mouseleave', () => highlight(false));
        }
      }
      line.append(label, tokenAmount('span', 'ctx-amount', tokens),
        html('span', 'ctx-share', pct(tokens !== null && total ? tokens / total * 100 : null)));
      parent.append(line);
    }

    const cache = box('ctx-cache'), hits = box('ctx-track');
    const input = u?.input ?? 0, cached = u?.cached ?? null;
    // Keep unclassified input and any unexplained gap in a single row.
    const output = u?.input != null && u.output !== null && input + u.output === u.total
      ? Math.min(u.output, Math.max(0, used - input)) : 0;
    let unknown = used - output;
    if (parts) {
      for (const [key, label] of groups) {
        unknown -= parts[key];
        if (parts[key]) addLine(rows, label, parts[key], capacity, key, track);
      }
    }
    if (output) addLine(rows, '本步输出', output, capacity, 'output', track);
    if (unknown) addLine(rows, '其他及未分类', unknown, capacity, 'unknown', track);
    addLine(rows, '剩余空间', capacity - used, capacity, 'free', track);

    if (input && cached !== null) cache.append(hits);
    addLine(cache, '缓存复用上下文', cached, input, 'cached', hits);
    addLine(cache, '本步新增输入', cached === null ? null : input - cached, input, 'fresh', hits);
    const how = details('占用取最近一次请求的总 Token 数，含输入和输出，最多计到窗口上限。工具栏显示整数，详情保留一位小数。分类占比以整个窗口为准，缓存复用和新增输入的占比以本次输入为准。' +
      '输入分类按本地记录估算，每 4 个 UTF-8 字节约 1 Token，超出输入量时等比缩减。插件只计可识别的技能说明。压缩后按保留内容重新估算。输入与输出之和与总量一致时才单列窗口内的输出，无法归类的部分计入未分类。' +
      '1K = 1,000 Token，1M = 1,000,000 Token。悬停数字可查看原值。');
    how.append(row('模型', m.model ?? '—'),
      tokenPair('已用 / 上限', ['ctx-used', used], ['ctx-capacity', capacity]),
      tokenPair('输入 / 输出', ['ctx-input', u?.input], ['ctx-output', u?.output]));
    main.append(cache, box('ctx-foot', html('span', '', '最近一次请求 · Token'),
      html('span', '', '已压缩 ' + fmt(m.compactions) + ' 次')), how);
  }

  let turnTimer: number | undefined;
  function stopTurnClock() {
    if (turnTimer !== undefined) window.clearInterval(turnTimer);
    turnTimer = undefined;
  }
  function turnTime(m: Metrics) {
    if (!m.turnRunning) return row('最近一轮用时', duration(m.turnDurationMs ?? null));
    const value = html('b', 'number', '进行中');
    const start = m.turnStartedAtMs;
    if (start != null && Number.isSafeInteger(start) && start > 0 && start <= Date.now()) {
      const tick = () => {
        const elapsed = Date.now() - start;
        value.textContent = elapsed < 0 ? '进行中' : elapsed < 1000 ? '<1 秒' : '≈' +
          (elapsed < 60000 ? Math.floor(elapsed / 1000) + ' 秒' : duration(elapsed));
      };
      tick();
      turnTimer = window.setInterval(tick, 1000);
    }
    return box('row', field('本轮已用时'), value);
  }

  const stepLabels = {
    UserMessage: '用户消息', AgentMessage: '回复', Reasoning: '推理', CommandExecution: '命令执行',
    SubAgentActivity: '子智能体', Extension: '扩展', McpToolCall: 'MCP 工具', FileChange: '文件变更',
    ContextCompaction: '上下文压缩', ImageView: '查看图片', Other: '其他',
  };
  function showSession(m: Metrics) {
    const how = details('轮次只计已完成任务。本地步数按已完成条目的类型和 ID 去重。响应数按用量记录中的响应 ID 去重。工具调用按函数和自定义工具的调用 ID 去重。');
    const totals = row('完成轮次 / 本地步数', fmt(m.turns) + ' / ' + fmt(m.steps));
    const steps = box('step-counts');
    const breakdown: string[] = [];
    for (const [key, label] of Object.entries(stepLabels)) {
      const count = m.stepCounts?.[key];
      if (!count) continue;
      steps.append(row(label, fmt(count)));
      breakdown.push(label + ' ' + fmt(count));
    }
    if (breakdown.length) {
      totals.title = breakdown.join(' · ');
      how.append(steps);
    }
    const { input, cached } = m.total ?? {};
    const uncached = input != null && cached != null ? input - cached : null;
    how.append(row('模型来源', m.modelSource === 'usage' ? '用量记录' : m.modelSource === 'context' ? '轮次配置' : '—'),
      tokenPair('累计输入 / 输出', ['session-input', m.total?.input], ['session-output', m.total?.output]),
      box('row', field('累计缓存输入'), tokenAmount('b', 'number session-cached', cached)),
      box('row', field('累计未缓存输入'), tokenAmount('b', 'number session-uncached', uncached)),
      box('note', '累计缓存命中率为累计缓存输入占累计输入的比例。悬停缩写数字可查看原值。绿线按同轮后续用量记录配对，范围为 0–100%。多个片段可能共用一条记录，缺值处断线。'),
      row('本模型有效片段', fmt(m.speedSamples)),
      row('本模型有效正文 Token', fmt(m.speedTokens)),
      row('本模型有效片段用时', m.speedDurationMs == null ? '—' : fmt(m.speedDurationMs) + ' ms'),
      box('note', '平均速度为本会话该模型的有效正文 Token 总数除以对应片段总秒数，含本轮已结束的片段。正文量和时长都须为正。虚线和图中均值按相同算法取最近最多 14 段。'),
      box('note', '紫点表示单段速度，短时集中写入可能使估值偏高。蓝线表示最近速度，取截至该段的最近 5 段，按速度从低到高累加时长，取首次达到总时长一半时的速度。'),
      box('note', '滚动峰值取这些时间加权中位数的最大值。只有一段时暂用本段速度，从第二段起计算滚动值，首段仍参与加权。'),
      row('最近完成轮首字等待', m.firstTextMs == null ? '—' : '≈' + ms(m.firstTextMs)),
      row('最近完成轮首 Token', ms(m.firstTokenMs)),
      box('note', '首字等待从用户消息记录到首段回复开始。首 Token 延迟取已完成轮次的客户端记录，按有值的 ' +
        fmt(m.firstTokenSamples) + ' 轮求平均。图中显示片段所属轮次的延迟。命令用时只合并有起止时间的命令执行区间，并行部分只计一次。'),
      row('模型总用时', '—'), row('流式状态', '—'), row('API 参考费用', '—'),
      box('note', '进行中的用时从本轮开始估算，结束后取客户端记录。回复片段用时累计本会话各模型的有效片段时长。记录模型未核实实际路由。缺少可靠依据时显示 —，费用未知不代表免费。'));
    main.append(totals, row('记录模型', m.model ?? '—'),
      box('row', field('累计 Token'), tokenAmount('b', 'number session-total', m.total?.total)),
      row('平均速度', tps(m.mean)), row('滚动峰值', tps(m.peak)), row('最近速度', tps(m.speed)),
      chart(m.trend, m.recentMean), row('累计缓存命中率', pct(ratio(m.total))));
    if (m.usagePending) main.append(box('usage-pending', '响应已记录，累计 Token 和缓存命中率待同步。'));
    main.append(box('session-times', row('响应数 / 工具调用', fmt(m.responses) + ' / ' + fmt(m.toolCalls)),
      turnTime(m), row('回复片段用时', duration(m.replyMs)), row('命令用时', duration(m.commandMs)),
      row('平均首 Token 延迟', ms(m.meanFirstTokenMs))), how);
  }

  function render() {
    if (!active) return;
    stopTurnClock();
    const scroll = panel.scrollTop;
    const focus = shadow.activeElement;
    const restore = focus?.matches('.chart') ? '.chart' : focus?.matches('summary') ? 'summary' : '';
    quota.detach();
    main.replaceChildren();
    panel.classList.toggle('ctx-panel', active === context);
    panel.classList.toggle('session-panel', active === speed);
    panel.classList.toggle('quota-panel', active === quota.chip);
    quota.refresh.hidden = active !== quota.chip;
    title.textContent = active === context ? '上下文窗口' : active === speed ? '会话统计' : '账号额度';
    const tag = active === context ? '会话快照 · 分项估算' :
      active === quota.chip ? '' : '回复片段 · 速度估算';
    badge.hidden = !tag;
    badge.title = badge.textContent = tag ?? '';
    if (active === quota.chip) quota.show(main);
    else if (typeof value === 'string') {
      main.append(box('notice', value === 'loading' ? '正在读取当前会话…' : '当前会话暂时无法读取，正在重试。'));
    } else {
      if (active === context) showContext(value);
      else showSession(value);
      if (value.partial) main.append(box('notice', '部分记录无法完整统计，结果可能有偏差。'));
    }
    if (restore) main.querySelector<HTMLElement>(restore)?.focus({ preventScroll: true });
    panel.scrollTop = scroll;
  }
  function locate() {
    if (!active) return;
    const anchor = host.getBoundingClientRect();
    const composer = host.parentElement?.getBoundingClientRect();
    const gap = 8;
    const top = Math.min(anchor.top, composer?.top ?? anchor.top);
    const margin = Number.parseFloat(getComputedStyle(host).getPropertyValue('--powertools-top-margin')) || 10;
    const above = top - gap - margin;
    const bottom = Math.max(anchor.bottom, composer?.bottom ?? 0);
    const below = innerHeight - bottom - gap - 10;
    const up = above >= 250 || above >= below;
    const room = up ? above : below;
    if (room < 90 || innerWidth < 175 || host.style.visibility === 'hidden') { hide(); return; }
    panel.style.maxHeight = Math.floor(room) + 'px';
    // Center each card on its own chip, constrained to the visible composer.
    const left = Math.max(10, Math.ceil(composer?.left ?? 0));
    const right = Math.min(innerWidth - 10, Math.floor(composer?.right ?? innerWidth));
    panel.style.maxWidth = (right - left) + 'px';
    const card = panel.getBoundingClientRect();
    const trigger = active.getBoundingClientRect();
    const target = (trigger.left + trigger.right - card.width) / 2;
    panel.style.left = Math.max(left, Math.min(Math.round(target), right - card.width)) + 'px';
    panel.style.top = Math.round(up ? top - gap - card.height : bottom + gap) + 'px';
  }
  function hide() {
    if (!active) return;
    stopTurnClock();
    active.setAttribute('aria-expanded', 'false');
    active = null;
    quota.detach();
    if (popover && panel.matches(':popover-open')) panel.hidePopover();
    panel.hidden = true;
    main.replaceChildren();
  }
  function toggle(chip: HTMLButtonElement) {
    if (chip.hidden) return;
    if (active === chip) { hide(); return; }
    if (active) active.setAttribute('aria-expanded', 'false');
    active = chip;
    active.setAttribute('aria-expanded', 'true');
    expanded = false;
    panel.hidden = false;
    if (popover && !panel.matches(':popover-open')) panel.showPopover();
    render();
    panel.scrollTop = 0;
    locate();
  }
  for (const [chip, key] of [[context, 'context'], [speed, 'session'], [quota.chip, 'quota']] as const) {
    chip.type = 'button';
    chip.dataset.metric = key;
    chip.setAttribute('aria-controls', panel.id);
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.addEventListener('click', () => toggle(chip));
  }
  close.addEventListener('click', () => {
    const opener = active;
    hide();
    if (shadow.activeElement === close || document.activeElement === host) opener?.focus({ preventScroll: true });
  });
  // Preserve the caret on pointer clicks, including in a live draft. Do not
  // intercept native keyboard or input events outside this shadow tree.
  shadow.addEventListener('mousedown', e => {
    if ((e.target as Element)?.closest('button')) e.preventDefault();
    e.stopPropagation();
  });
  for (const name of ['click', 'pointerdown', 'dblclick']) shadow.addEventListener(name, e => e.stopPropagation());
  document.addEventListener('pointerdown', e => {
    if (active && !e.composedPath().includes(host)) hide();
  }, { signal, capture: true });
  document.addEventListener('keydown', e => {
    if (!active || e.isComposing || e.key !== 'Escape') return;
    const opener = active;
    const focused = document.activeElement === host;
    hide();
    if (focused) {
      opener.focus({ preventScroll: true });
      e.stopPropagation();
    }
  }, { signal, capture: true });
  const watch = new ResizeObserver(locate);
  watch.observe(panel);
  function theme() {
    let dark: boolean | undefined;
    for (let el = host.parentElement; el && dark === undefined; el = el.parentElement) {
      const styles = getComputedStyle(el);
      const rgb = styles.backgroundColor.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
      if (rgb && Number(rgb[4] ?? 1) >= .8) dark = Number(rgb[1]) * .21 + Number(rgb[2]) * .72 + Number(rgb[3]) * .07 < 130;
      else if (el.matches('.dark,[data-theme="dark"]')) dark = true;
      else if (el.matches('.light,[data-theme="light"]')) dark = false;
    }
    dark ??= matchMedia('(prefers-color-scheme: dark)').matches;
    const name = dark ? 'dark' : 'light';
    if (host.dataset.theme !== name) host.dataset.theme = name;
  }
  function update(view: MetricsView | undefined, quotaView: QuotaView, extensions?: EnhancementView) {
    theme();
    chat?.update(extensions);
    const changed = quota.update(quotaView);
    if (changed && active === quota.chip) render();
    const signature = JSON.stringify(view ?? null);
    if (signature === last) return;
    value = view ?? 'unavailable';
    last = signature;
    const m = typeof view === 'object' ? view : null;
    const p = percent(m);
    // A thread ID alone has no usage or timing data. Reveal each chip
    // independently, and close its details if the reading disappears.
    context.hidden = p === null;
    speed.hidden = !m?.trend.length;
    speed.dataset.tone = m?.speed == null ? 'neutral' : 'speed';
    if (active?.hidden) hide();
    if (!m) return;
    if (p !== null) {
      arc.setAttribute('stroke-dasharray', p + ' 100');
      context.dataset.tone = contextTone(p);
    }
    contextText.textContent = p === null ? '—' : Math.round(p) + '%';
    needle.style.visibility = m.speed == null ? 'hidden' : '';
    if (m.speed != null) {
      // The logarithmic dial spans 0–240 tok/s, with ~47 tok/s at twelve o'clock.
      const fraction = Math.log1p(Math.min(m.speed, 240) / 15) / Math.log1p(240 / 15);
      needle.style.transform = 'rotate(' + Math.round(210 * fraction - 105) + 'deg)';
    }
    speedText.textContent = m.speed == null ? '—' : speedValue(m.speed) + ' tok/s';
    context.title = '上下文已用 ' + contextText.textContent + ' · 查看构成';
    speed.title = '最近有效速度 ' + tps(m.speed) + ' · 查看会话统计';
    for (const button of [context, speed]) button.setAttribute('aria-label', button.title);
    if (active !== quota.chip) render();
  }
  // A transparent wrapper can leave the icons visible while taking
  // their clicks. Check both sides of the closed shadow boundary.
  function clickable() {
    return [context, speed, quota.chip].every(chip => {
      if (chip.hidden) return true;
      const rect = chip.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return document.elementFromPoint(x, y) === host && chip.contains(shadow.elementFromPoint(x, y));
    });
  }
  return {
    update, locate, clickable, hide, chatRequest:()=>chat?.request(),
    readings: () => ({ context: !context.hidden, speed: !speed.hidden }),
    dispose() { chat?.dispose(); controller.abort(); watch.disconnect(); hide(); },
  };
}
