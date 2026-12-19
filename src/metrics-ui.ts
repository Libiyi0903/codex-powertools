import type { Metrics, MetricsView, Trend } from './metrics.ts';
import type { QuotaView } from './quota.ts';
import type { describeQuota } from './quota-display.ts';
import type { createQuotaUI } from './quota-ui.ts';

// Serialized for an isolated world. Dependencies are explicitly supplied.
// Render text through DOM APIs, never interpret rollout data as markup.
export function mountMetrics(host: HTMLElement, css: string, createQuota: typeof createQuotaUI,
    describe: typeof describeQuota, refreshQuota: () => void) {
  host.dataset.place = 'inline';
  host.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2;visibility:hidden;display:block;width:max-content;margin:0;user-select:none';
  const shadow = host.attachShadow({ mode: 'closed' });
  const controller = new AbortController();
  const { signal } = controller;
  function html<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  const box = (cls: string, ...children: (Node | string)[]) => {
    const node = html('div', cls);
    node.append(...children);
    return node;
  };
  function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  const icon = () => svg('svg', { viewBox: '0 0 18 18', width: 16, height: 16, fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'aria-hidden': 'true' });
  const dot = (color: string) => {
    const d = html('i', 'dot');
    d.style.color = 'var(--' + color + ')';
    return d;
  };
  const field = (name: string) => html('span', 'field', name);
  const row = (name: string, value: string) => box('row', field(name), html('b', 'number', value));
  const tile = (name: string, value: string) => box('tile', field(name), html('b', '', value));
  const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const fmt = (n?: number | null) => n == null ? '—' : number.format(n);
  const pct = (n?: number | null) => n == null ? '—' : n > 0 && n < 0.1 ? '<0.1%' :
    n < 100 && n > 99.9 ? '>99.9%' : Number(n.toFixed(1)) + '%';
  const speedValue = (n: number) => n < 0.1 ? '<0.1' : n.toFixed(1);
  const rate = (n?: number | null) => n == null ? '—' : '≈' + speedValue(n);
  const ms = (n: number | null) => n === null ? '—' : n < 1000 ? n + ' ms' : (n / 1000).toFixed(2) + ' 秒';
  const ratio = (usage: Metrics['last']) => usage?.input && usage.cached !== null ? usage.cached * 100 / usage.input : null;
  const percent = (m: Metrics | null) => m?.window && m.used !== null ? m.used * 100 / m.window : null;
  const ringColor = (p: number | null) => p === null ? 'dim' : p >= 90 ? 'low' : p >= 75 ? 'ochre' : 'blue';

  const ring = icon();
  const arc = svg('circle', { cx: 9, cy: 9, r: 6.8, pathLength: 100, transform: 'rotate(-90 9 9)', 'stroke-width': 2.3 });
  ring.append(svg('circle', { cx: 9, cy: 9, r: 6.8, opacity: 0.26, 'stroke-width': 2.3 }), arc);
  const gauge = icon();
  gauge.append(svg('circle', { cx: 9, cy: 9, r: 7.1 }),
    svg('path', { d: 'M3.9 8a5.2 5.2 0 0 1 8.5-2.8', opacity: .35 }),
    svg('path', { d: 'M9 9.5l4.1-3.2' }), svg('circle', { cx: 9, cy: 9.5, r: .7, fill: 'currentColor' }));
  const context = html('button', 'chip'), speed = html('button', 'chip');
  const contextText = html('span'), speedText = html('span');
  context.append(ring, contextText);
  speed.append(gauge, speedText);
  const quota = createQuota(describe, refreshQuota);
  const bar = box('bar', context, speed, quota.chip);
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', '输入框指标');
  const panel = box('panel');
  panel.id = 'powertools-metrics';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'metrics-title');
  panel.hidden = true;
  const popover = typeof panel.showPopover === 'function';
  if (popover) panel.popover = 'manual';
  const title = html('h2');
  title.id = 'metrics-title';
  const badge = html('span', 'tag');
  const close = html('button', 'close');
  close.type = 'button';
  close.setAttribute('aria-label', '关闭详情');
  const cross = icon();
  cross.append(svg('path', { d: 'M5 5l8 8M13 5l-8 8' }));
  close.append(cross);
  const main = box('main');
  panel.append(box('header', title, badge, close), main);
  shadow.append(html('style', '', css), bar, panel);
  let active: HTMLButtonElement | null = null;
  let value: MetricsView = 'loading';
  let last = '';
  let expanded = false;
  function details(body: string) {
    const how = html('details');
    how.open = expanded;
    how.append(html('summary', '', '统计口径'), box('note', body));
    how.addEventListener('toggle', () => { if (how.isConnected) { expanded = how.open; locate(); } });
    return how;
  }

  function chart(points: Trend[]) {
    const block = box('section');
    block.append(box('barhead', html('b', '', points.length ? '最近 ' + points.length + ' 个回复片段' : '近期趋势'),
      box('legend', box('pair', dot('blue'), '速度'), box('pair', dot('mint'), '缓存'))));
    if (!points.some(p => p.speed !== null || p.cache !== null)) {
      block.append(box('empty', '等待带计时或用量的回复片段'));
      return block;
    }
    const top = Math.max(10, Math.ceil(Math.max(...points.map(p => p.speed ?? 0)) / 10) * 10);
    const area = box('chart');
    const plot = svg('svg', { viewBox: '0 0 300 80', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const x = (i: number) => points.length === 1 ? 150 : 4 + i * 292 / (points.length - 1);
    for (const y of [5, 40, 75]) plot.append(svg('path', { d: 'M4 ' + y + 'h292',
      stroke: 'var(--line)', 'stroke-dasharray': y === 40 ? '3 4' : 'none' }));
    const guide = svg('line', { y1: 3, y2: 77, stroke: 'var(--dim)', 'stroke-dasharray': '2 2' });
    plot.append(guide);
    const marks: SVGCircleElement[] = [];
    for (const key of ['cache', 'speed'] as const) {
      const color = key === 'speed' ? 'var(--blue)' : 'var(--mint)';
      const scale = key === 'speed' ? top : 100;
      let data = '', gap = true;
      points.forEach((p, i) => {
        const sample = p[key];
        if (sample === null) { gap = true; return; }
        const y = 75 - 70 * sample / scale;
        data += (gap ? 'M' : 'L') + x(i) + ' ' + y;
        gap = false;
        const point = svg('circle', { cx: x(i), cy: y, fill: color, r: 1.8, 'data-idx': i });
        marks.push(point);
      });
      plot.append(svg('path', { d: data, stroke: color, 'stroke-width': 1.9, 'stroke-linejoin': 'round',
        'stroke-linecap': 'round', fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    }
    plot.append(...marks);
    const output = box('chart-value');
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
      marks.forEach(p => p.setAttribute('r', Number(p.dataset.idx) === i ? '3.3' : '1.8'));
      const p = points[i]!;
      output.textContent = (i === points.length - 1 ? '最近' : '第 ' + (i + 1) + ' 段') +
        '　' + rate(p.speed) + ' tok/s　·　缓存 ' + pct(p.cache);
      area.setAttribute('aria-valuenow', String(i + 1));
      area.setAttribute('aria-valuetext', output.textContent);
    }
    area.addEventListener('pointermove', event => {
      const b = plot.getBoundingClientRect();
      if (b.width) show(Math.round(((event.clientX - b.left) / b.width * 300 - 4) / 292 * (points.length - 1)));
    });
    area.addEventListener('pointerleave', () => show(points.length - 1));
    area.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      show(e.key === 'Home' ? 0 : e.key === 'End' ? points.length - 1 : selected + (e.key === 'ArrowLeft' ? -1 : 1));
    });
    area.append(box('axis', html('span', '', top + ' tok/s'), html('span', '', '100%')), plot,
      box('axis', html('span', '', '0'), html('span', '', '0%')));
    show(points.length - 1);
    block.append(area, output);
    return block;
  }

  function showContext(m: Metrics) {
    const usagePercent = percent(m), used = m.used;
    const meter = box('track meter');
    if (usagePercent !== null) {
      const fill = html('i');
      fill.style.cssText = 'background:var(--' + ringColor(usagePercent) + ');width:' + usagePercent + '%';
      if (usagePercent > 0) meter.append(fill);
    }
    main.append(box('hero', box('', box('major', pct(usagePercent)), field('上下文已用')),
      box('align', html('strong', '', fmt(used) + ' / ' + fmt(m.window) + ' tokens'),
        box('muted', '剩余 ' + fmt(used !== null && m.window ? m.window - used : null)))), meter);
    if (m.breakdown && used) {
      const track = box('track'), rows = box('rows');
      for (const [key, name, color] of [
        ['dialogue', '对话', 'blue'], ['instructions', '指令与工具定义', 'sky'], ['skills', '技能说明', 'purple'],
        ['calls', '工具调用', 'ochre'], ['results', '工具结果', 'mint'], ['unknown', '未分类', 'dim'],
      ] as const) {
        const tokens = m.breakdown[key];
        const portion = tokens / used * 100;
        if (tokens) {
          const piece = html('i');
          piece.style.cssText = 'flex:' + tokens + ' 1 0%;background:var(--' + color + ')';
          track.append(piece);
        }
        rows.append(box('row', box('field', dot(color), name), html('span', 'number', '≈' + fmt(tokens)),
          html('span', 'share', pct(portion))));
      }
      main.append(box('section', box('barhead', html('b', '', '上下文构成'), field('估算 · tokens')), track, rows));
    } else {
      main.append(box('notice', used == null ? '等待下一次有效的上下文用量。' : '本次用量没有足够的分类信息。'));
    }
    const u = m.last;
    const fresh = u?.input != null && u.cached != null ? u.input - u.cached : null;
    main.append(box('section', box('barhead', html('b', '', '最近一次请求'), field('已压缩 ' + m.compactions + ' 次')),
      row('输入 / 输出', fmt(u?.input) + ' / ' + fmt(u?.output)),
      row('复用缓存 / 新增输入', fmt(u?.cached) + ' / ' + fmt(fresh)),
      row('缓存命中率', pct(ratio(u)))),
      details('占用取最近一次请求总量，最多计到模型窗口上限。分类按可见文本的 UTF-8 字节数粗估，每 4 字节约 1 token。超出总量时按比例缩减，余量计入未分类。压缩后根据保留内容重新估算。缓存已包含在输入中。'));
  }

  function showSession(m: Metrics) {
    main.append(box('barhead', html('b', '', '生成速度'), field('估算 · tok/s')),
      box('split tinted', tile('最近有效', rate(m.speed)), tile('会话平均', rate(m.mean)), tile('峰值', rate(m.peak))),
      chart(m.trend),
      box('section', box('barhead', html('b', '', '最近完成的一轮')),
        box('split', tile('首字等待', m.firstTextMs == null ? '—' : '≈' + ms(m.firstTextMs)),
          tile('首 Token 耗时', ms(m.firstTokenMs)))),
      box('section', box('barhead', html('b', '', '会话累计'), field('已完成 ' + m.turns + ' 轮')),
        row('总用量', fmt(m.total?.total) + ' tokens'),
        row('输入 / 输出', fmt(m.total?.input) + ' / ' + fmt(m.total?.output)),
        row('缓存输入 / 命中率', fmt(m.total?.cached) + ' / ' + pct(ratio(m.total)))),
      details('每段速度按该段文本的 token 数和生成时长估算。平均速度按时长加权，排除工具执行与等待。曲线左轴为速度，右轴为对应请求的缓存输入占比。首字等待从用户消息记录到首段回复开始，首 Token 耗时取客户端完成事件。缺失数据以 — 表示。'));
  }

  function render() {
    if (!active) return;
    const scroll = panel.scrollTop;
    const focus = shadow.activeElement;
    const restore = focus?.matches('.chart') ? '.chart' : focus?.matches('summary') ? 'summary' :
      focus?.matches('.quota-refresh') ? '.quota-refresh' : '';
    quota.detach();
    main.replaceChildren();
    title.textContent = active === context ? '上下文用量' : active === speed ? '会话统计' : '剩余额度';
    const model = active === quota.chip ? 'Codex' : typeof value === 'object' ? value.model : null;
    badge.hidden = !model;
    badge.title = badge.textContent = model ?? '';
    if (active === quota.chip) quota.show(main);
    else if (typeof value === 'string') {
      main.append(box('notice', value === 'loading' ? '正在读取当前会话…' : '当前会话暂时无法读取，正在重试。'));
    } else {
      if (active === context) showContext(value);
      else showSession(value);
      if (value.partial) main.append(box('notice', '已跳过损坏或超大的记录，部分统计可能不完整。'));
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
    const left = Math.max(10, Math.min(anchor.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 10));
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(up ? top - gap - panel.offsetHeight : bottom + gap) + 'px';
  }
  function hide() {
    if (!active) return;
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
  function update(view: MetricsView | undefined, quotaView: QuotaView) {
    theme();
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
    speed.hidden = m?.speed == null;
    if (active?.hidden) hide();
    if (!m) return;
    arc.setAttribute('stroke-dasharray', (p ?? 0) + ' 100');
    arc.setAttribute('stroke', p !== null && p >= 75 ? 'var(--' + ringColor(p) + ')' : 'currentColor');
    arc.setAttribute('opacity', p ? '1' : '0');
    contextText.textContent = pct(p);
    speedText.textContent = m?.speed == null ? '—' : speedValue(m.speed) + ' tok/s';
    speed.toggleAttribute('data-ready', m?.speed != null);
    context.title = '上下文已用 ' + pct(p) + ' · 查看构成';
    speed.title = '最近有效速度 ' + rate(m?.speed) + ' tok/s · 查看会话统计';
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
    update, locate, clickable,
    dispose() { controller.abort(); watch.disconnect(); hide(); },
  };
}
