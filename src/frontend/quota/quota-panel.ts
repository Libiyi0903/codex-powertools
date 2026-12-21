import type { describeQuota } from './quota-display.ts';
import type { QuotaView } from '../../contracts/quota.ts';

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
  const isLow = (item: Item) => item.remaining < 20;
  const chipColor = (item: Item) => isLow(item) ? 'var(--critical)' :
    item.remaining < 50 ? 'var(--warning)' : 'var(--healthy)';
  function rings(items: Item[], size: number) {
    const single = items.length === 1 ? items[0] : undefined;
    const center = items.length ? 9 : 24;
    const s = svg('svg', { viewBox: `0 0 ${center * 2} ${center * 2}`, width: size, height: size,
      fill: 'none', 'aria-hidden': 'true', class: 'quota-rings' });
    if (!items.length) {
      s.append(svg('circle', { cx: 24, cy: 24, r: 19, stroke: 'var(--dim)',
        'stroke-width': 4, 'stroke-dasharray': '4 5', 'stroke-linecap': 'round' }));
    }
    items.forEach((item, i) => {
      const attrs = { cx: center, cy: center, r: single ? 6.5 : i ? 4.1 : 7.4,
        'stroke-width': single ? 1.9 : 2, stroke: chipColor(item) };
      s.append(svg('circle', { ...attrs, opacity: i ? .22 : .2 }));
      if (item.remaining > 0) s.append(svg('circle', { ...attrs, pathLength: 100,
        transform: `rotate(-90 ${center} ${center})`, 'stroke-linecap': item.remaining < 3 ? 'butt' : 'round',
        'stroke-dasharray': item.remaining + ' 100', 'data-minutes': item.minutes }));
    });
    if (single) s.append(svg('path', { d: 'M9.6 5.5 7.1 9.4h2l-.7 3.1 2.5-3.9h-2Z', fill: chipColor(single) }));
    return s;
  }
  function bar(item: Item) {
    const track = html('quota-meter');
    track.setAttribute('role', 'meter');
    track.setAttribute('aria-label', item.title + '剩余');
    track.setAttribute('aria-valuenow', String(item.remaining));
    track.setAttribute('aria-valuetext', item.percent);
    if (item.remaining > 0) {
      const fill = document.createElement('i');
      fill.style.width = item.remaining + '%';
      track.append(fill);
    }
    return track;
  }
  function drawChip(model: Model) {
    chip.replaceChildren(rings(model.items, model.items.length > 1 ? 17 : 16));
    chip.dataset.state = model.state;
    if (model.items.length) {
      model.items.forEach((item, i) => {
        if (i) chip.append(span('quota-divider', '/'));
        const label = span('quota-chip-label');
        label.style.color = chipColor(item);
        if (item.minutes !== 300 && item.minutes !== 10080) label.append(span('quota-short', item.short));
        label.append(span('quota-left', item.percent));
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
  const coolingDown = () => performance.now() - lastManual < 2500;
  function update(view: QuotaView, model = describe(view, Date.now())) {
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
  const refresh = document.createElement('button');
  refresh.className = 'quota-refresh';
  refresh.type = 'button';
  refresh.title = '刷新当前账号额度';
  refresh.setAttribute('aria-label', refresh.title);
  const icon = svg('svg', { viewBox: '0 0 16 16', height: 14, width: 14, fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  icon.append(svg('path', { d: 'M13 6a5.3 5.3 0 1 0 .1 4M13.4 2.5V6H10' }));
  const label = span('');
  refresh.append(icon, label);
  refresh.addEventListener('click', () => {
    if (refresh.disabled) return;
    lastManual = performance.now();
    refresh.disabled = true;
    label.textContent = '刷新中…';
    request();
  });

  function paceMark() {
    const mark = svg('svg', { width: 2, height: 10, viewBox: '0 0 2 10', 'aria-hidden': 'true' });
    mark.append(svg('rect', { width: 2, height: 10, rx: 1, fill: 'currentColor' }));
    return mark;
  }
  function showPace(block: HTMLElement, meter: HTMLElement) {
    const mark = paceMark();
    mark.classList.add('quota-mark');
    mark.prepend(svg('rect', { x: -1, y: -1, width: 4, height: 12, rx: 2, fill: 'var(--paper)' }));
    meter.append(mark);
    const pace = html('quota-pace');
    const legend = html('quota-line quota-legend');
    const target = span('quota-target');
    const targetText = document.createTextNode('');
    target.append(paceMark(), targetText);
    legend.append(target, span('', '本地估算'));
    const progress = html('quota-line');
    const day = span(''), delta = span('quota-delta');
    progress.append(day, delta);
    const forecast = html('quota-line quota-forecast');
    const budget = span('quota-budget'), projection = span('quota-projection');
    forecast.append(budget, projection);
    const rate = (value: number) => (value < .01 ? '<0.01' : value.toFixed(2)) + '%/天';
    pace.append(legend, progress, forecast);
    block.append(pace);
    return (current: Model) => {
      const p = current.pace;
      if (!p) return;
      targetText.data = '7 天匀速参考 ' + p.timeLabel;
      mark.style.left = p.timeLeft + '%';
      meter.title = target.title = '竖线表示匀速消耗时应剩的额度。' + p.text + '。';
      day.textContent = '第 ' + p.dayIndex + ' / 7 天';
      const diff = Math.round(Math.abs(p.remaining - p.timeLeft)) + ' 个百分点';
      delta.dataset.status = p.status;
      delta.textContent = {
        untouched: '本周尚未使用', early: '周期刚开始', depleted: p.rounded ? '客户端显示剩余 0%' : '本周额度已用完',
        fast: '消耗超前 ' + diff, surplus: '余量多 ' + diff, steady: '节奏平稳',
      }[p.status];
      delta.title = p.text;
      forecast.hidden = p.status === 'early' || p.status === 'untouched' || p.status === 'depleted';
      if (forecast.hidden) return;
      const daily = p.dailyBudget < 1 ? '<1' : Math.round(p.dailyBudget);
      budget.textContent = p.isFinalDay ? '最后一天剩余 ' + p.quotaLabel : '后续预算 ' + daily + '%/天';
      budget.title = p.isFinalDay ? '距重置不足 24 小时，显示本周剩余额度。' :
        '把剩余的 ' + p.quotaLabel + ' 周额度均分到重置前，约 ' + rate(p.dailyBudget) + '。';
      const scope = p.otherDepleted ? '周额度' : '';
      projection.textContent = p.dailyUsed === null
        ? (p.uncertain ? '用量接近 2%，暂不预测' : '用量不足 2%，暂不预测')
        : scope + (p.willLastUntilReset ? '预计可撑至重置' : '预计可撑 ' + p.durationLabel);
      projection.title = p.dailyUsed === null
        ? '本周已用量达到 2% 后再估算。客户端圆环的整数读数可能经过取整。'
        : '本周平均消耗约 ' + rate(p.dailyUsed) + '，含空闲时间。仅估算周额度，其他额度可能更早用完。';
    };
  }
  function show(main: HTMLElement) {
    detach();
    const model = describe(data, Date.now());
    // The period can expire between the last worker frame and the click.
    update(data, model);
    const { items, pace } = model;
    const busy = model.state === 'loading' || model.refreshing;
    const updateClocks: ((current: Model) => void)[] = [];
    label.textContent = busy ? '刷新中…' : '刷新额度';
    refresh.disabled = busy || coolingDown();
    if (items.length) {
      const group = html('quota-line quota-group');
      const nativeOnly = data.state === 'ready' && data.nativeOnly;
      const cached = data.state === 'ready' && data.fromCache;
      const synced = data.state === 'ready' && data.mirrored;
      const held = !nativeOnly && !synced && items.some(item => item.rounded);
      const stamp = span('muted', cached ? '官方用量缓存 · ' + model.checked : nativeOnly ? '跟随客户端用量' :
        (synced ? '跟随客户端 · 核验 ' : held ? '上次圆环读数 · 核验 ' : '上次更新 ') + model.checked);
      if (nativeOnly) stamp.title = '仅显示当前窗口官方用量的百分比，暂时无法核验重置时间。';
      if (cached) stamp.title = '客户端最近一次写入用量缓存的时间。收起侧栏后仍可接收更新。';
      if (synced) stamp.title = '剩余比例跟随侧栏用量圆环，重置时间来自最近核验的账号额度。';
      if (held) stamp.title = '圆环跟随已暂停，保留同一账号和周期的最近可见读数。可手动刷新额度。';
      const source = span('quota-source', 'Codex');
      const dot = svg('svg', { width: 7, height: 7, viewBox: '0 0 7 7', 'aria-hidden': 'true' });
      dot.append(svg('circle', { cx: 3.5, cy: 3.5, r: 3.5, fill: 'var(--quota-blue)' }));
      source.prepend(dot);
      group.append(source, stamp);
      main.append(group);
      for (const item of items) {
        const block = html('quota-period');
        block.dataset.minutes = String(item.minutes);
        if (isLow(item)) block.classList.add('quota-low');
        const heading = html('quota-line quota-heading');
        const remaining = span('quota-balance', '剩余 ');
        const percent = span('quota-percent', item.percent);
        if (item.rounded) percent.title = '客户端用量圆环显示的整数百分比，可能经过取整。';
        remaining.append(percent);
        heading.append(span('quota-period-name', item.title), remaining);
        const meter = bar(item);
        const caption = html('quota-line quota-reset');
        caption.append(span('', item.resetsAt === null ? item.reset : '重置时间 ' + item.reset));
        if (item.countdown !== null) {
          const clock = span('quota-clock');
          caption.append(clock);
          updateClocks.push(current => {
            const left = current.items.find(w => w.minutes === item.minutes)?.countdown;
            clock.textContent = left ? left + ' 后' : '';
          });
        }
        block.append(heading, meter, caption);
        if (item.minutes === 10080 && pace) updateClocks.push(showPace(block, meter));
        main.append(block);
      }
      for (const refreshClock of updateClocks) refreshClock(model);
    } else {
      const notice = html('quota-notice');
      notice.setAttribute('role', 'status');
      notice.append(rings([], 32), html('muted', model.message));
      main.append(notice);
    }
    timer = window.setInterval(() => {
      const now = Date.now();
      const current = describe(data, now);
      if (current.items.length !== items.length || !!current.pace !== !!pace) {
        main.replaceChildren();
        show(main);
        return;
      }
      for (const refreshClock of updateClocks) refreshClock(current);
      if (!busy && refresh.disabled && !coolingDown()) {
        refresh.disabled = false;
        label.textContent = '刷新额度';
      }
    }, 1000);
  }
  return { chip, refresh, show, update, detach };
}
