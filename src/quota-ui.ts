import type { describeQuota } from './quota-display.ts';
import type { QuotaView } from './quota.ts';

// Self-contained, like the rest of the isolated-world controls. The only
// action leaving this widget is a boolean request to read the current limits.
export function createQuotaUI(describe: typeof describeQuota, request: () => void) {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'chip quota-chip';
  const html = (cls: string, text = '') => {
    const el = document.createElement('div');
    el.className = cls;
    el.textContent = text;
    return el;
  };
  const span = (cls: string, text = '') => {
    const el = document.createElement('span');
    el.className = cls;
    el.textContent = text;
    return el;
  };
  function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, number | string>) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    return el;
  }
  type Model = ReturnType<typeof describe>;
  type Item = Model['items'][number];
  const color = (item: Item, i: number, items: Item[]) => {
    if (item.minutes === 10080) return 'var(--blue)';
    if (item.minutes === 300) return 'var(--mint)';
    if (items.some(w => w.minutes === 300 || w.minutes === 10080)) return 'var(--ochre)';
    return i === 0 ? 'var(--mint)' : 'var(--blue)';
  };
  function rings(items: Item[], size: number, inline = false) {
    const s = svg('svg', { viewBox: '0 0 48 48', width: size, height: size,
      fill: 'none', 'aria-hidden': 'true', class: 'quota-rings' });
    if (!items.length) {
      s.append(svg('circle', { cx: 24, cy: 24, r: 19, stroke: 'var(--dim)',
        'stroke-width': 4, 'stroke-dasharray': '4 5', 'stroke-linecap': 'round' }));
    }
    items.forEach((item, i) => {
      const stroke = inline ? item.remaining <= 10 ? 'var(--low)' : 'currentColor' : color(item, i, items);
      const attrs = { cx: 24, cy: 24, r: i ? 11 : 19.5, 'stroke-width': 4.7, stroke };
      s.append(svg('circle', { ...attrs, opacity: .2 }));
      if (item.remaining > 0) s.append(svg('circle', { ...attrs, pathLength: 100,
        transform: 'rotate(-90 24 24)', 'stroke-linecap': item.remaining < 3 ? 'butt' : 'round',
        'stroke-dasharray': item.remaining + ' 100', 'data-minutes': item.minutes }));
    });
    if (items.length === 1 && items[0]!.short.length <= 2) {
      const text = svg('text', { x: 24, y: 24, 'text-anchor': 'middle', 'dominant-baseline': 'central', class: 'quota-center' });
      text.textContent = items[0]!.short;
      s.append(text);
    }
    return s;
  }
  function bar(value: number, color: string) {
    const track = html('track meter');
    if (value > 0) {
      const fill = document.createElement('i');
      fill.style.background = color;
      fill.style.width = value + '%';
      track.append(fill);
    }
    return track;
  }
  function drawChip(model: Model) {
    chip.replaceChildren(rings(model.items, 18, true));
    chip.dataset.state = model.state;
    if (model.items.length) {
      const pair = model.items[0]?.minutes === 300 && model.items[1]?.minutes === 10080;
      model.items.forEach((item, i) => {
        if (i) chip.append(span('quota-divider', '/'));
        const label = span('quota-chip-label');
        if (!pair) label.append(span('quota-short', item.short));
        label.append(span('quota-left', item.percent));
        if (item.remaining <= 10) label.classList.add('quota-low');
        chip.append(label);
      });
    } else chip.append(span('', model.state === 'loading' ? '查询中' : '额度 —'));
    const summary = model.message || model.items.map(item => item.title + '剩余 ' + item.percent).join(' · ');
    chip.title = model.refreshing ? summary + ' · 刷新中…' : summary;
    chip.setAttribute('aria-busy', String(model.state === 'loading' || model.refreshing));
    chip.setAttribute('aria-label', '额度详情，' + chip.title);
  }
  let data: QuotaView = { state: 'loading' };
  let previous = '';
  let timer: number | undefined;
  let lastManual = -Infinity;
  function update(view: QuotaView) {
    const now = Date.now();
    const model = describe(view, now);
    const signature = JSON.stringify([view, model.items.length]);
    if (signature === previous) return false;
    previous = signature;
    data = view;
    drawChip(model);
    return true;
  }
  function detach() {
    window.clearInterval(timer);
    timer = undefined;
  }
  function show(main: HTMLElement) {
    detach();
    const model = describe(data, Date.now());
    const { items, pace } = model;
    const busy = model.state === 'loading' || model.refreshing;
    const updateClocks: ((current: Model) => void)[] = [];
    if (items.length) {
      const overview = html('quota-overview tinted');
      const stats = html('quota-stats');
      overview.append(rings(items, 75), stats);
      items.forEach((item, i) => {
        const itemRow = html('quota-summary');
        const dot = span('dot');
        dot.style.color = color(item, i, items);
        const name = span('field');
        name.append(dot, item.title);
        const digits = span('quota-percent', item.percent);
        if (item.remaining <= 10) digits.classList.add('quota-low');
        itemRow.append(name, digits);
        stats.append(itemRow);
      });
      main.append(overview);
      items.forEach((item, i) => {
        const block = html('section quota-period');
        const heading = html('barhead');
        const period = span('quota-period-name', item.title);
        const reset = span('muted', item.resetsAt === null ? item.reset : '重置时间 ' + item.reset);
        heading.append(period, reset);
        const meter = bar(item.remaining, color(item, i, items));
        meter.setAttribute('role', 'meter');
        meter.setAttribute('aria-label', item.title + '剩余');
        meter.setAttribute('aria-valuenow', String(item.remaining));
        meter.setAttribute('aria-valuetext', item.percent);
        const caption = html('row');
        const clock = span('number quota-clock', item.countdown ?? '—');
        caption.append(span('field', '距离重置'), clock);
        block.append(heading, meter, caption);
        block.dataset.minutes = String(item.minutes);
        main.append(block);
        updateClocks.push(current => {
          clock.textContent = current.items.find(w => w.minutes === item.minutes)?.countdown ?? '—';
        });
      });
      if (pace) {
        const block = html('section quota-pace');
        const heading = html('barhead');
        heading.append(span('quota-period-name', '7 天匀速参考'), span('muted', '仅供参考'));
        const comparison = html('quota-compare');
        const meta = html('row');
        const left = span('field', '剩余额度 ' + pace.quotaLabel);
        const right = span('field', '剩余时间 ' + pace.timeLabel);
        meta.append(left, right);
        const axis = bar(pace.remaining, 'var(--blue)');
        const mark = span('quota-mark');
        mark.style.left = pace.timeLeft + '%';
        comparison.append(axis, mark);
        const message = html('quota-delta', pace.text);
        message.dataset.direction = pace.delta < 0 ? 'below' : pace.delta > 0 ? 'above' : 'even';
        const explanation = html('note', '竖线表示本周窗口的剩余时间占比，实际额度以 Codex 为准。');
        block.append(heading, comparison, meta, message, explanation);
        main.append(block);
        updateClocks.push(current => {
          if (!current.pace) return;
          right.textContent = '剩余时间 ' + current.pace.timeLabel;
          mark.style.left = current.pace.timeLeft + '%';
          message.textContent = current.pace.text;
          message.dataset.direction = current.pace.delta < 0 ? 'below' : current.pace.delta > 0 ? 'above' : 'even';
        });
      }
    } else {
      const notice = html('quota-notice');
      notice.setAttribute('role', 'status');
      notice.append(rings([], 44), html('muted', model.message));
      main.append(notice);
    }
    const footer = html('footnote quota-footer');
    const synced = data.state === 'ready' && data.mirrored;
    const stamp = span('', model.checked ? (synced ? '跟随客户端 · 核验 ' : '上次更新 ') + model.checked : 'Codex 额度');
    if (synced) stamp.title = '剩余比例跟随侧栏用量圆环，重置时间来自最近核验的账号额度。';
    const refresh = document.createElement('button');
    refresh.className = 'quota-refresh';
    refresh.type = 'button';
    const icon = svg('svg', { viewBox: '0 0 16 16', height: 14, width: 14, fill: 'none',
      stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    icon.append(svg('path', { d: 'M13 6a5.3 5.3 0 1 0 .1 4M13.4 2.5V6H10' }));
    const label = span('', busy ? '刷新中…' : '刷新额度');
    refresh.append(icon, label);
    refresh.disabled = busy || Date.now() - lastManual < 2500;
    refresh.addEventListener('click', () => {
      if (refresh.disabled) return;
      lastManual = Date.now();
      refresh.disabled = true;
      label.textContent = '刷新中…';
      request();
    });
    footer.append(stamp, refresh);
    main.append(footer);
    timer = window.setInterval(() => {
      const now = Date.now();
      const current = describe(data, now);
      if (current.items.length !== items.length || !!current.pace !== !!pace) {
        drawChip(current);
        main.replaceChildren();
        show(main);
        return;
      }
      for (const refreshClock of updateClocks) refreshClock(current);
      if (!busy && refresh.disabled && now - lastManual >= 2500) {
        refresh.disabled = false;
        label.textContent = '刷新额度';
      }
    }, 1000);
  }
  return { chip, show, update, detach };
}
