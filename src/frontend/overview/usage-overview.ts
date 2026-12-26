import { createDom } from '../shell/dom.ts';
import { segmentedControl } from '../shell/segmented-control.ts';
import { createUsageBreakdown } from './usage-breakdown.ts';
import type { dashboardControls } from '../shell/dashboard-controls.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { UsageView } from '../../contracts/account-usage.ts';
import type { LocalBucket, LocalPeriod, LocalSummary, LocalView } from '../../contracts/local-usage.ts';

// Serialized into the desktop world. Older hosts can supply daily usage only.
export function mountOverview(root: HTMLElement, controls: ReturnType<typeof dashboardControls>,
    dispatch: (action: 'local' | 'usage') => void) {
  const { el, box, span } = createDom();
  const { dial, refreshButton } = controls;
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const stamp = (d: Date) => date(d).replaceAll('-', '/') + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const format = (n: number) => n.toLocaleString('zh-CN');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format;
  function cacheHit(input: number, cached: number) {
    const percent = input ? cached * 100 / input : null;
    const text = percent === null ? '—' : percent > 0 && percent < .1 ? '<0.1%' :
      percent < 100 && percent > 99.9 ? '>99.9%' : Number(percent.toFixed(1)) + '%';
    return { percent, text };
  }
  function field(name: string, options: Record<string, string>, reason = '') {
    const select = el('select', '');
    select.setAttribute('aria-label', name);
    for (const [value, label] of Object.entries(options)) select.add(new Option(label, value));
    select.disabled = !!reason;
    const label = el('label', 'field', select);
    label.title = reason;
    return { select, label };
  }
  const period = field('用量周期', { cycle: '本轮周限额内用量', today: '今天', '24h': '最近 24 小时',
    week: '近 7 日（含今天）', month: '近 30 日（含今天）', latest: '截至最新记录的 7 天' });
  const account = field('账号', { current: '当前账号' }, '仅支持当前工作空间的已核验成员，无法查询其他账号。');
  const range = el('p', 'range'), dialBox = box('dialbox'), state = span(''), updated = span('', 'stamp');
  let refreshing = false;
  const reload = refreshButton(() => dispatch(local ? 'local' : 'usage'));
  const cycle = el('section', 'card banner cycle',
    box('intro', box('signal', state, box('sync-time', updated, reload.node)),
      el('h2', '', span('Codex'), ' 用量概览')),
    dialBox, box('filters', period.label, account.label, range));

  function icon(path: string) {
    const symbol = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    symbol.setAttribute('viewBox', '0 0 24 24');
    symbol.setAttribute('aria-hidden', 'true');
    const line = document.createElementNS(symbol.namespaceURI!, 'path');
    line.setAttribute('d', path);
    symbol.append(line);
    return symbol;
  }
  function metric(label: string, path: string, detail: string) {
    const title = el('h2', 'fill', label);
    const value = box('value', '—'), note = box('detail', detail);
    const card = el('section', 'card metric', box('row', title, box('tile', icon(path))), value, note);
    return { card, value, note, title, label, detail };
  }
  const requests = metric('模型请求次数', 'M2 16h9m-4-4 4 4-4 4M22 8H11m4-4-4 4 4 4', '未提供逐次请求记录');
  const tokens = metric('累计 Token', 'm2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5', '');
  const fees = metric('费用', 'M5 20V3l2 1 2-1 3 1 3-1 2 1 2-1v16q0 2-2 2H5q-2 0-2-2v-2h12v2q0 2 2 2M8 8h8M8 12h5',
    '未提供实际账单');
  const turnSummary = box('row turn-summary');
  turnSummary.hidden = true;
  const metrics = box('metrics', requests.card, tokens.card, fees.card, turnSummary);
  const heatBody = box('heat-body');
  const measures = segmentedControl('热力图指标', { Token:'Token', 请求:'请求', 费用:'费用' }, name => {
    measure = name;
    refresh();
  });
  const heat = el('section', 'card usage-heat', box('row', el('h2', 'fill', '用量热力图'), measures.node), heatBody);
  const healthTitle = el('h2', '', '模型健康时间线');
  const health = el('section', 'card health', healthTitle);
  const cycleNotice = box('cycle-notice');
  cycleNotice.setAttribute('role', 'status');
  const scope = box('local-scope');
  scope.hidden = true;
  root.append(cycle, cycleNotice, metrics, scope, heat, health);
  let usage: UsageView = { state: 'idle' }, measure: 'Token' | '请求' | '费用' = 'Token';
  let local: LocalView | undefined = { state: 'idle' };
  let receivedLocal = false;
  let lastHeader = '', lastBoard = '', lastMeasure = '';
  const shortcut = el('button', 'shortcut', '查看近 7 日');
  shortcut.onclick = e => {
    if (!e.isTrusted) return;
    period.select.value = 'week';
    measure = 'Token';
    refresh();
    period.select.focus({ preventScroll: true });
  };
  period.select.onchange = () => refresh();

  let quota: QuotaView = { state: 'loading' };
  const weekMs = 7 * 86_400_000;
  function header(now: Date, count: number, first: Date, last: string, reset: number | null, validReset: boolean,
      view?: LocalView, summary?: LocalSummary) {
    const source = view ?? usage;
    state.textContent = view ? '本机记录' : '工作空间用量';
    updated.textContent = source.state === 'ready' ? '本地时间 ' + stamp(new Date(source.checkedAt)) + ' 更新' :
      view && view.state !== 'ready' ? localMessages[view.state] : '';
    updated.hidden = !updated.textContent;
    const weekly = period.select.value === 'cycle';
    if (summary) {
      range.textContent = stamp(new Date(summary.start)) + ' — ' + stamp(new Date(summary.end));
    } else if (weekly && !validReset) {
      range.textContent = quota.state === 'loading' ? '正在读取周限额…' :
        reset && reset <= now.getTime() ? '本轮已到期，等待新读数' : '暂无可核验的周限额窗口';
    } else if (view) {
      range.textContent = view.state === 'ready' ? '暂无可核验的统计窗口' : '统计区间待确认';
    } else if (count > 1) {
      const through = last === date(now) ? '（含今天）' : '（截至最新记录）';
      range.textContent = last ? date(first) + ' — ' + last + through : '暂无可核验的最新记录';
    } else {
      const start = weekly && reset ? reset - weekMs : count ? first.getTime() : now.getTime() - 86_400_000;
      range.textContent = stamp(new Date(start)) + ' — ' + stamp(now);
    }
  }

  // This clock belongs to the account. Changing a report must never change its deadline.
  let lastClock = '';
  function weeklyClock(now: number, reset: number | null) {
    const mins = reset === null ? null : Math.ceil((reset - now) / 60_000);
    const key = reset + '/' + mins;
    if (key === lastClock) return;
    lastClock = key;
    const digits = box('timer');
    if (mins !== null) {
      if (mins >= 1440) digits.append(String(Math.floor(mins / 1440)), el('small', '', '天'));
      digits.append(pad(Math.floor(mins / 60) % 24), el('small', '', '时'), pad(mins % 60), el('small', '', '分'));
      digits.setAttribute('role', 'timer');
      digits.setAttribute('aria-label', digits.textContent!);
    } else {
      digits.classList.add('missing-value');
      digits.append('—');
    }
    const detail = reset === null ? '重置时间待确认' : stamp(new Date(reset)) + ' 重置';
    const fraction = reset === null ? null : 1 - (reset - now) / weekMs;
    const progress = dial(fraction, '时间进度');
    progress.title = '本轮周限额已过去的时间比例，与额度使用量无关。';
    dialBox.replaceChildren(box('dial-time', span('距周限额重置'), digits, el('p', '', detail)), progress);
  }

  const usageMessages = {
    idle: '等待工作空间用量', loading: '正在读取工作空间用量…', identity: '尚未核实当前工作空间和成员',
    'signed-out': '无法访问工作空间用量，请检查登录和授权', unsupported: '当前登录方式不支持工作空间用量',
    timeout: '读取工作空间用量超时', network: '网络异常，无法读取工作空间用量', expired: '用量已过期，请刷新',
    failed: '读取工作空间用量失败', unavailable: '工作空间用量暂不可用', 'no-limits': '工作空间用量暂不可用',
  };
  function board(first: Date, count: number) {
    health.append(el('p', 'muted', '缺少每次请求的模型、时间和结果，暂时无法绘制时间线。'));
    const missing = usage.state !== 'ready' ? usageMessages[usage.state] :
      count ? '暂无可用的每日用量' : '每日用量无法拆分到小时';
    tokens.note.textContent = missing;
    const byDate = new Map(usage.state === 'ready' ? usage.days.map(d => [d.startDate, d.tokens]) : []);
    const entries = Array.from({ length: count }, (_, i) => {
      const key = date(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i));
      return { key, value: byDate.get(key) ?? null };
    });
    const values = entries.flatMap(e => e.value === null ? [] : [e.value]);
    const total = values.reduce((a, b) => a + b, 0);
    if (values.length) {
      if (!Number.isSafeInteger(total)) tokens.note.textContent = '合计超出精确范围';
      else if (values.length === count) {
        tokens.value.textContent = compact(total);
        tokens.value.title = format(total) + ' Token';
        tokens.note.textContent = '按返回日期统计';
      } else {
        tokens.note.textContent = '已返回 ' + values.length + ' / ' + count + ' 日，小计 ' + compact(total) + ' Token';
        tokens.note.title = '小计 ' + format(total) + ' Token';
      }
    }
    if (measure !== 'Token' || !values.length) {
      const text = measure === '请求' ? '未提供按时间记录的请求明细。' : measure === '费用' ?
        '未提供按时间拆分的账单。' : !count ? '当前范围需要分时明细，可切换到日历日查看 Token。' : missing;
      heatBody.replaceChildren(el('p', 'muted', text));
      if (measure === 'Token' && !count) heatBody.append(shortcut);
      return;
    }
    const peak = Math.max(...values);
    const grid = box('daily-grid'), readout = span('', 'day-readout');
    const hint = peak ? '已知峰值 ' + entries.find(e => e.value === peak)!.key + ' · ' + format(peak) + ' Token' :
      '有记录的日期均为 0 Token';
    readout.textContent = hint;
    for (const { key, value } of entries) {
      const text = key + ' · ' + (value === null ? '数据不完整' : format(value) + ' Token');
      const cell = el('button', 'day-cell', key.slice(5).replace('-', '/'));
      cell.setAttribute('aria-label', text);
      if (value === null) cell.classList.add('missing');
      else if (value > 0) cell.dataset.level = String(Math.ceil(value / peak * 4));
      cell.onfocus = cell.onpointerenter = cell.onclick = () => { readout.textContent = text; };
      grid.append(cell);
    }
    grid.onpointerleave = () => { if (!grid.matches(':focus-within')) readout.textContent = hint; };
    grid.addEventListener('focusout', () => { readout.textContent = hint; });
    const caption = box('row daily-caption', readout);
    if (values.length < count) caption.append(span('斜纹表示缺数'));
    heatBody.replaceChildren(grid, caption);
  }

  const localMessages = {
    idle: '等待本机统计', loading: '正在读取本机记录…', identity: '等待核验当前成员',
    unavailable: '本机会话或数据库不可用', failed: '本机统计读取失败，请刷新重试', expired: '统计已过期，请刷新',
  };
  const money = (n: number | null) => n === null ? '—' : n > 0 && n < .0001 ? '<$0.0001' :
    '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 });
  function interval({ start, end }: LocalBucket) {
    const label = (ms: number) => {
      const d = new Date(ms);
      return stamp(d) + (end - start < 60_000 ? ':' + pad(d.getSeconds()) : '');
    };
    const a = label(start), b = label(end);
    return a.slice(5) + ' – ' + b.slice(a.slice(0, 10) === b.slice(0, 10) ? 11 : 5);
  }

  // Use the report boundaries, not the beginning of the last data bucket.
  function timeAxis({ start, end }: LocalSummary, cls: string, segments: number) {
    const axis = box(cls);
    const duration = end - start;
    const crossDay = date(new Date(start)) !== date(new Date(end));
    for (let i = 0; i <= segments; i++) {
      const at = new Date(start + duration * i / segments);
      const label = stamp(at);
      const time = label.slice(11) + (duration < 240_000 ? ':' + pad(at.getSeconds()) : '');
      const day = label.slice(5, 10);
      axis.append(span(crossDay && (i === 0 || i === segments) ? day + ' ' + time :
        duration > 2 * 86_400_000 ? day : time));
    }
    return axis;
  }

  // Keep all 32 points, including sub-dollar changes. A gap in
  // pricing must not be drawn as a real zero or connected across periods.
  function spark(card: HTMLElement, values: (number | null)[]) {
    const max = Math.max(0, ...values.map(v => v ?? 0));
    if (!max) return;
    const chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chart.setAttribute('viewBox', '0 0 300 36');
    chart.setAttribute('preserveAspectRatio', 'none');
    chart.setAttribute('aria-hidden', 'true');
    chart.classList.add('spark');
    const x = (i: number) => i * 300 / Math.max(1, values.length - 1);
    let coordinates: string[] = [];
    for (const [i, v] of values.entries()) {
      if (v === null) continue;
      coordinates.push(x(i) + ',' + (34 - 30 * v / max));
      if (values[i + 1] != null) continue;
      const run = coordinates.join(' ');
      const fill = document.createElementNS(chart.namespaceURI!, 'polygon');
      fill.setAttribute('points', x(i - coordinates.length + 1) + ',36 ' + run + ' ' + x(i) + ',36');
      const line = document.createElementNS(chart.namespaceURI!, 'polyline');
      line.setAttribute('points', coordinates.length === 1 ? run + ' ' + run : run);
      chart.append(fill, line);
      coordinates = [];
    }
    card.append(chart);
  }

  // One tab stop per grid. Time advances down each column, then to the right.
  function addCell(grid: HTMLElement, css: string, text: string, readout: HTMLElement, rows = 1) {
    const index = grid.childElementCount;
    const cell = el('button', css);
    cell.type = 'button';
    cell.tabIndex = index ? -1 : 0;
    cell.setAttribute('aria-label', text);
    cell.onfocus = cell.onpointerenter = cell.onclick = () => showCell(cell, readout);
    cell.onkeydown = e => {
      const target = e.key === 'ArrowLeft' ? grid.children[index - rows] :
        e.key === 'ArrowRight' ? grid.children[index + rows] :
        e.key === 'ArrowUp' && index % rows ? cell.previousElementSibling :
        e.key === 'ArrowDown' && index % rows < rows - 1 ? cell.nextElementSibling :
        e.key === 'Home' ? grid.firstElementChild : e.key === 'End' ? grid.lastElementChild : null;
      if (target instanceof HTMLElement) {
        e.preventDefault();
        grid.querySelector<HTMLElement>('[tabindex="0"]')!.tabIndex = -1;
        target.tabIndex = 0;
        target.focus();
      }
    };
    grid.append(cell);
    return cell;
  }
  function showCell(cell: HTMLElement, readout: HTMLElement) {
    readout.textContent = cell.getAttribute('aria-label');
    if (readout.classList.contains('heat-tip')) {
      const x = cell.offsetLeft + (cell.offsetWidth - readout.offsetWidth) / 2;
      const limit = cell.parentElement!.clientWidth - readout.offsetWidth;
      readout.style.left = Math.max(0, Math.min(limit, x)) + 'px';
      readout.style.top = cell.offsetTop + 'px';
    }
  }
  function clearReadoutOnLeave(grid: HTMLElement, readout: HTMLElement) {
    grid.onpointerleave = () => {
      const focused = grid.querySelector<HTMLElement>('button:focus-visible');
      if (focused) showCell(focused, readout);
      else readout.textContent = '';
    };
    grid.addEventListener('focusout', () => { readout.textContent = ''; });
  }
  function localHeat(summary: LocalSummary) {
    const grid = box('local-heat'), readout = box('heat-tip day-readout');
    const axis = timeAxis(summary, 'heat-axis', 4);
    const cost = measure === '费用';
    const metric = (b: LocalBucket) => cost ? b.cost : measure === '请求' ? b.requests : b.tokens;
    const peak = Math.max(0, ...summary.heat.map(b => metric(b) ?? 0));
    for (const b of summary.heat) {
      const value = metric(b);
      const detail = !b.requests ? '无观测' : value === null ? '未定价' :
        cost ? '估算 ' + money(value) + ' · 已定价 ' + format(b.priced) + ' / ' + format(b.requests) :
        format(value) + (measure === '请求' ? ' 次请求' : ' Token');
      const cell = addCell(grid, 'heat-cell', interval(b) + ' · ' + detail, readout, 7);
      cell.dataset.state = !b.requests ? 'empty' : value === null ? 'unpriced' :
        cost && b.priced < b.requests ? 'partial' : 'known';
      if (value && peak) cell.dataset.level = String(Math.ceil(value / peak * 4));
    }
    clearReadoutOnLeave(grid, readout);
    heatBody.replaceChildren(grid, axis, readout);
  }

  function hasTurns(s: LocalSummary) {
    return s.completed + s.failed + s.interrupted > 0;
  }

  function turnCounts(s: LocalSummary, partial: boolean) {
    const count = (n: number) => partial && !hasTurns(s) ? '—' : format(n);
    return [span('完成 ' + count(s.completed), 'done'), span('失败 ' + count(s.failed), 'failed'),
      span('中断 ' + count(s.interrupted), 'interrupted')];
  }

  function localHealth(s: LocalSummary, partial: boolean) {
    const rows = box('health-rows'), readout = span('', 'health-readout muted');
    for (const m of s.models.slice(0, 8)) {
      const rail = box('health-rail');
      const name = span(m.model, 'health-label');
      name.title = m.model + ' · ' + format(m.tokens) + ' Token';
      for (const [i, b] of s.points.entries()) {
        const n = m.buckets[i] ?? 0;
        const tip = m.model + ' · ' + interval(b) + ' · ' + (n ? '已记录 ' + format(n) + ' 次响应' : '无观测');
        const cell = addCell(rail, 'health-cell', tip, readout);
        if (n) cell.dataset.state = 'recorded';
      }
      const requests = span(format(m.requests) + ' 次', 'rail-total');
      requests.title = format(m.requests) + ' 次请求';
      rows.append(box('health-row', name, rail, requests));
    }
    if (!s.models.length) rows.append(span('此时间范围内没有可显示的模型响应。', 'muted'));

    const rail = box('health-rail');
    for (const [i, b] of s.points.entries()) {
      const v = s.turnBuckets[i]!;
      const outcome = v.failed ? 'failed' : v.interrupted ? 'interrupted' : v.completed ? 'completed' : '';
      const tip = outcome ? '完成 ' + format(v.completed) + ' · 失败 ' + format(v.failed) + ' · 中断 ' + format(v.interrupted) : '无观测';
      const cell = addCell(rail, 'health-cell', '轮次 · ' + interval(b) + ' · ' + tip, readout);
      if (outcome) cell.dataset.state = outcome;
    }
    const total = s.completed + s.failed;
    const percent = total ? s.completed / total * 100 : null;
    const rate = span(percent === null ? '—' : s.failed && percent > 99.99 ? '>99.99%' :
      s.completed && percent < .01 ? '<0.01%' : Number(percent.toFixed(2)) + '%', 'turn-rate rail-total');
    rate.classList.toggle('missing-value', percent === null);
    rate.title = '轮次成功率按完成数除以完成与失败之和计算，中断单列。';
    rows.append(box('turn-row', span('轮次成功率', 'health-label'), rail, rate));
    clearReadoutOnLeave(rows, readout);
    healthTitle.title = '按 Token 用量展示前 8 个模型。轮次按结束时间统计，同一格内优先显示失败，其次为中断。';
    const counts = box('row turn-counts', ...turnCounts(s, partial));
    health.append(rows, counts, readout);
    if (s.errors.length) {
      const errors = el('details', 'turn-errors', el('summary', '', '查看失败详情' +
        (s.failed > s.errors.length ? '（最近 ' + s.errors.length + ' 条）' : '')));
      for (const item of s.errors) {
        const duration = item.durationMs === null ? '—' :
          item.durationMs < 1000 ? item.durationMs + ' ms' : (item.durationMs / 1000).toFixed(1) + ' s';
        errors.append(box('turn-error', span(stamp(new Date(item.at))), span(item.model || '模型未知'),
          span(item.error || '未知错误'), span('用时 ' + duration)));
      }
      health.append(errors);
    }
  }

  function localBoard(view: LocalView, s?: LocalSummary) {
    fees.title.textContent = '标准 API 参考费用';
    requests.note.textContent = '按本机响应记录去重';
    if (view.state !== 'ready' || !s) {
      const message = view.state !== 'ready' ? localMessages[view.state] : period.select.value === 'cycle' ?
        '暂无有效周限额窗口，请切换时间范围。' : '暂无可核验的统计窗口。';
      tokens.note.textContent = '含输入与输出';
      fees.note.textContent = '按公开 API 标准价估算';
      heatBody.replaceChildren(el('p', 'muted', message));
      health.append(el('p', 'muted', message));
      return;
    }
    // Only a confirmed, in-range omission warrants an alert. Uncertainty
    // still prevents us from reporting a zero before the first usable row.
    const uncertain = view.partial || !!s.pendingUsage || !!s.missingUsage;
    const known = !uncertain || s.requests > 0;
    requests.value.textContent = known ? format(s.requests) : '—';
    requests.value.title = (known ? format(s.requests) + ' 次请求，' : '') + '按有用量记录的响应 ID 去重。' +
      (known ? '含子线程 ' + format(s.children) + ' · 压缩 ' + format(s.compactions) + '，两者可能重叠。' : '') +
      (known || s.guardians ? '另计自动审核 ' + format(s.guardians) + ' 次。' : '') +
      '一轮可包含多次响应。本机记录未提供重试错误次数。';
    requests.note.title = requests.value.title;
    turnSummary.replaceChildren(el('strong', '', '轮次结果'), ...turnCounts(s, uncertain));
    turnSummary.hidden = false;
    if (known) {
      tokens.value.textContent = compact(s.tokens);
      tokens.value.title = format(s.tokens) + ' Token';
      const { percent: hit, text } = cacheHit(s.input, s.cache);
      tokens.note.append(box('', compact(s.input) + ' 输入 / ' + compact(s.output) + ' 输出'),
        box('', '缓存命中 ', hit === null ? text : span(text,
          hit >= 75 ? 'done' : hit > 0 && hit < 40 ? 'low-hit' : ''), ' (' + compact(s.cache) + ')'));
      tokens.note.title = '输入 ' + format(s.input) + '，其中缓存读取 ' + format(s.cache) + '。输出 ' + format(s.output) + '。';
      fees.value.textContent = money(s.cost);
      fees.value.title = s.cost === null ? '没有可定价的响应。' : '仅汇总已定价的响应，均价按已定价次数计算。';
      fees.note.append(box('', '单次均价 ' + money(s.cost !== null && s.priced > 0 ? s.cost / s.priced : null)));
      if (s.priced < s.requests) {
        fees.note.append(box('unpriced', '已定价 ' + format(s.priced) + ' / ' + format(s.requests) + ' 次请求'));
      }
    } else {
      tokens.note.textContent = '暂无可核验用量';
      fees.note.textContent = '暂无可估算用量';
    }
    scope.hidden = false;
    if (s.missingUsage) scope.append(span('部分用量记录未能计入，仅显示已读取小计。', 'warning'));
    if (view.noFiles) scope.append(span('当前成员暂无可核验的本机会话。'));
    else if (view.unscoped) scope.append(span('已排除缺少账号标记的文件。'));
    scope.append(span('按 ' + view.priceDate + ' API 标准价估算，实付金额以账单为准。'));
    if (s.requests) {
      spark(requests.card, s.points.map(p => p.requests));
      spark(tokens.card, s.points.map(p => p.tokens));
      spark(fees.card, s.points.map(p => p.requests ? p.cost : 0));
    }
    localHealth(s, uncertain);
  }
  const breakdown = createUsageBreakdown({ format, compact, money, cacheHit, timeAxis, interval, addCell, clearReadoutOnLeave });
  root.append(breakdown.node);
  function refresh(now = new Date()) {
    const key = period.select.value as LocalPeriod;
    const view = local;
    const count = key === 'latest' || key === 'week' ? 7 : key === 'month' ? 30 : key === 'today' ? 1 : 0;
    const today = date(now);
    // Keep seven consecutive dates. A reporting delay moves the endpoint,
    // never a hole inside the interval. A recorded zero is a usable endpoint.
    const last = view || key !== 'latest' ? today : usage.state === 'ready'
      ? usage.days.findLast(d => d.startDate <= today && d.tokens !== null)?.startDate ?? '' : '';
    const first = new Date((last || today) + 'T00:00:00');
    first.setDate(first.getDate() - Math.max(0, count - 1));
    const seconds = quota.state === 'ready' ? quota.windows.find(w => w.minutes === 10080)?.resetsAt : null;
    const reset = seconds && Number.isSafeInteger(seconds) ? seconds * 1000 : null;
    const fresh = reset !== null && reset > now.getTime() && reset <= now.getTime() + weekMs;
    weeklyClock(now.getTime(), fresh ? reset : null);
    account.label.hidden = !!view;
    const selected = view?.state === 'ready' ? view.ranges[key] : undefined;
    const summary = key === 'cycle' && (!fresh || selected?.start !== reset - weekMs) ? undefined : selected;
    // A failed turn can precede the first response with recorded usage.
    const emptyCycle = key === 'cycle' && view?.state === 'ready' && summary?.requests === 0 &&
      !hasTurns(summary) && !summary.missingUsage && !view.noFiles && !view.unscoped;
    const state = view?.state ?? usage.state;
    reload.update(view ? '刷新本机统计' : '刷新工作空间用量', refreshing || state === 'loading',
      state === 'idle' || state === 'identity' || state === 'signed-out' || state === 'unsupported');
    const headerKey = [key, last, Math.floor(now.getTime() / 60_000), reset, quota.state, fresh, !!view].join('/');
    if (headerKey !== lastHeader) {
      lastHeader = headerKey;
      header(now, count, first, last, reset, fresh, view, summary);
    }
    const boardKey = [key, view ? '' : measure, last, !!view, !!summary].join('/');
    if (boardKey !== lastBoard || measure !== lastMeasure) {
      lastMeasure = measure;
      measures.set(measure);
      if (summary && !emptyCycle) localHeat(summary);
    }
    if (boardKey !== lastBoard) {
      lastBoard = boardKey;
      account.select.options[0]!.text = state === 'identity' ? '当前账号 · 待核验' :
        state === 'signed-out' ? '授权不可用' : '当前账号';
      metrics.classList.toggle('local', !!view);
      for (const m of [requests, tokens, fees]) {
        m.card.querySelector('.spark')?.remove();
        m.title.textContent = m.label;
        m.value.textContent = '—';
        m.value.removeAttribute('title');
        m.note.textContent = view ? '' : m.detail;
        m.note.removeAttribute('title');
      }
      cycleNotice.replaceChildren();
      turnSummary.hidden = true;
      turnSummary.replaceChildren();
      scope.replaceChildren();
      scope.hidden = true;
      const showErrors = health.querySelector<HTMLDetailsElement>('.turn-errors')?.open;
      healthTitle.removeAttribute('title');
      health.replaceChildren(healthTitle);
      metrics.hidden = heat.hidden = health.hidden = emptyCycle;
      breakdown.render(emptyCycle ? undefined : summary);
      if (emptyCycle) {
        heatBody.replaceChildren();
        const title = summary.pendingUsage ? '本轮用量记录待确认' :
          view.partial ? '周限额重置后暂无可核验的用量记录' : '本轮暂无用量记录';
        const message = box('', el('strong', '', title));
        if (summary.pendingUsage) message.append(el('p', '', '本机已读到新记录，请稍后刷新。'));
        cycleNotice.append(controls.icon('clock'), message);
        if (view.ranges.week?.requests) cycleNotice.append(shortcut);
      } else if (view) localBoard(view, summary);
      else board(first, count);
      const errors = health.querySelector<HTMLDetailsElement>('.turn-errors');
      if (errors && showErrors) errors.open = true;
      for (const m of [requests, tokens, fees]) m.value.classList.toggle('missing-value', m.value.textContent === '—');
    }
  }
  return {
    update(next: QuotaView, data?: UsageView, snapshot?: LocalView, pending = false) {
      quota = next;
      refreshing = pending;
      if (snapshot) receivedLocal = true;
      if (snapshot && (local?.state !== snapshot.state || snapshot.state === 'ready')) {
        local = snapshot;
        lastBoard = lastHeader = '';
      }
      if (!receivedLocal && data && (usage.state !== data.state || data.state === 'ready')) {
        local = undefined;
        usage = data;
        lastBoard = lastHeader = '';
      }
      refresh();
    },
    tick: refresh,
  };
}
