import { createDom } from '../shell/dom.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { UsageView } from '../../contracts/account-usage.ts';
import type { LocalBucket, LocalPeriod, LocalSummary, LocalView, OriginFilter } from '../../contracts/local-usage.ts';

// Serialized into the desktop world. Older hosts can supply daily usage only.
export function mountOverview(root: HTMLElement, dial: (fraction: number | null, label: string) => HTMLElement,
    dispatch: (action: 'local' | 'usage') => void, reload: HTMLButtonElement) {
  const { el, box, span } = createDom();
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const stamp = (d: Date) => date(d).replaceAll('-', '/') + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const format = (n: number) => n.toLocaleString('zh-CN');
  const compact = (n: number) => n < 10000 ? format(n) :
    (n / (n >= 1e8 ? 1e8 : 10000)).toFixed(1).replace(/\.0$/, '') + (n >= 1e8 ? '亿' : '万');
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
    week: '近 7 日（含今天）', month: '近 30 个日历日', latest: '截至最新记录的 7 天' });
  const account = field('账号', { current: '当前账号' }, '仅支持当前工作空间的已核验成员，无法查询其他账号。');
  const origins = field('本机用量来源', { all: '本机合并', desktop: '仅桌面', cli: '仅 CLI', unknown: '来源未知' });
  origins.label.hidden = true;
  origins.label.title = '按响应去重后区分来源，无法核验的记录只计入合并与来源未知。';
  const range = el('p', 'range'), dialBox = box('dialbox'), state = span('');
  const lastRefresh = { local: -Infinity, usage: -Infinity };
  function refreshSource() {
    if (reload.disabled) return;
    const action = local ? 'local' : 'usage';
    lastRefresh[action] = Date.now();
    reload.disabled = true;
    dispatch(action);
  }
  const cycle = el('section', 'card banner cycle',
    box('intro', box('signal', state), el('h2', '', span('Codex'), ' 周期概览'), range),
    dialBox, box('filters', period.label, account.label, origins.label));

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
    const title = span(label, 'fill');
    const value = box('value', '—'), note = box('detail', detail);
    const card = el('section', 'card metric', box('row', title, box('tile', icon(path))), value, note);
    return { card, value, note, title, label, detail };
  }
  const requests = metric('请求次数', 'M2 16h9m-4-4 4 4-4 4M22 8H11m4-4-4 4 4 4', '未提供逐次请求记录');
  const tokens = metric('累计 Token', 'm2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5', '');
  const fees = metric('费用', 'M5 20V3l2 1 2-1 3 1 3-1 2 1 2-1v16q0 2-2 2H5q-2 0-2-2v-2h12v2q0 2 2 2M8 8h8M8 12h5',
    '未提供实际账单');
  const metrics = box('metrics', requests.card, tokens.card, fees.card);
  const measures = box('pill'), heatBody = box('heat-body');
  measures.setAttribute('role', 'group');
  measures.setAttribute('aria-label', '热力图指标');
  const heat = el('section', 'card usage-heat', box('row', el('h2', 'fill', '用量热力图'), measures), heatBody);
  const healthTitle = el('h2', '', '模型健康时间线');
  const health = el('section', 'card health', healthTitle);
  const scope = box('local-scope');
  scope.hidden = true;
  root.append(cycle, metrics, scope, heat, health);
  let usage: UsageView = { state: 'idle' }, measure = 'Token';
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
  for (const name of ['Token', '请求', '费用']) {
    const button = el('button', '', name);
    button.onclick = e => {
      if (!e.isTrusted) return;
      measure = name;
      refresh();
    };
    measures.append(button);
  }
  period.select.onchange = () => refresh();
  origins.select.onchange = () => refresh();

  let quota: QuotaView = { state: 'loading' };
  function header(now: Date, count: number, first: Date, last: string, reset: number | null,
      view?: LocalView, summary?: LocalSummary) {
    const key = period.select.value;
    // Calendar buckets and the quota clock have different boundaries.
    const weekly = key === 'cycle' || (!view && key === 'latest');
    const end = weekly ? reset : key === '24h' ? null :
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const start = weekly ? end && end - 7 * 86400000 : key === '24h' ?
      now.getTime() - 86400000 : first.getTime();
    const valid = start != null && start <= now.getTime() && (end == null || now.getTime() < end);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    state.textContent = count ? '工作空间用量 · 按返回日期' :
      zone === 'Asia/Shanghai' ? '北京时间' : '本地时间 · ' + zone;
    const through = last === date(now) ? '（含今天）' : '（截至最新记录）';
    range.textContent = count > 1 ? date(first) + ' — ' + last + through :
      valid ? stamp(new Date(start)) + ' — ' + stamp(now) : quota.state === 'loading' ? '正在读取周限额…' :
        end && end <= now.getTime() ? '本轮已到期，等待新读数' : '暂无可核验的周限额窗口';
    if (view) {
      state.textContent = '本机记录 · ' + (view.state === 'ready' ? '本地时间 ' + stamp(new Date(view.checkedAt)) + ' 更新' : localMessages[view.state]);
      if (summary) range.textContent = stamp(new Date(summary.start)) + ' — ' + stamp(new Date(summary.end));
      else if (!weekly || valid) range.textContent = view.state === 'ready' ? '暂无可核验的统计窗口' : '统计区间待确认';
    }
    const label = weekly ? '距周限额重置' : key === 'today' ? '距今天结束' : count ? '日历日范围' : '统计时长';
    const digits = box('timer');
    const timed = weekly || key === 'today';
    if (!timed) digits.append(String(count || 24), el('small', '', count ? '天' : '小时'));
    else if (valid && end) {
      const mins = Math.ceil((end - now.getTime()) / 60000);
      if (mins >= 1440) digits.append(String(Math.floor(mins / 1440)), el('small', '', '天'));
      digits.append(pad(Math.floor(mins / 60) % 24), el('small', '', '时'), pad(mins % 60), el('small', '', '分'));
    } else digits.append('—');
    const detail = !valid ? '重置时间待确认' : timed && end ? stamp(new Date(end)) +
      (weekly ? ' 重置' : ' 截止') : count ? (view && key === 'latest' ? '截至最新记录' : '含今天 · 按日统计') :
        '截至 ' + stamp(view?.state === 'ready' ? new Date(view.checkedAt) : now);
    const fraction = valid && end ? (now.getTime() - start) / (end - start) : null;
    dialBox.replaceChildren(box('dial-time', span(label), digits, el('p', '', detail)),
      dial(fraction, key === '24h' ? '滚动窗口' : '时间进度'));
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
        tokens.note.textContent = '工作空间 · 按返回日期统计';
      } else tokens.note.textContent = '已返回 ' + values.length + ' / ' + count + ' 日，小计 ' + format(total) + ' Token';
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
      cell.title = text;
      cell.setAttribute('aria-label', text);
      if (value === null) cell.classList.add('missing');
      else if (value > 0) cell.dataset.level = String(Math.ceil(value / peak * 4));
      cell.onfocus = cell.onpointerenter = cell.onclick = () => { readout.textContent = text; };
      grid.append(cell);
    }
    grid.onpointerleave = () => { if (!grid.matches(':focus-within')) readout.textContent = hint; };
    grid.addEventListener('focusout', () => { readout.textContent = hint; });
    heatBody.replaceChildren(grid, box('row daily-caption', readout,
      span('工作空间 · 按日统计' + (values.length < count ? ' · 斜纹表示缺数' : ''))));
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
    if (rows === 1) cell.title = text;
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
    const axis = box('heat-axis');
    const duration = summary.end - summary.start;
    const showTime = duration <= 2 * 86_400_000;
    for (const i of [0, 92, 185, 278, 370]) {
      const d = new Date(summary.heat[i]!.start);
      const label = stamp(d);
      axis.append(span(showTime ? label.slice(11) + (duration < 240_000 ? ':' + pad(d.getSeconds()) : '') : label.slice(5, 10)));
    }
    const cost = measure === '费用';
    const metric = (b: LocalBucket) => cost ? b.cost : measure === '请求' ? b.requests : b.tokens;
    const peak = Math.max(0, ...summary.heat.map(b => metric(b) ?? 0));
    for (const b of summary.heat) {
      const value = metric(b);
      const detail = !b.requests ? '无观测' : value === null ? '未定价' :
        cost ? '估算 ' + money(value) + ' · 已定价 ' + b.priced + ' / ' + b.requests :
        format(value) + (measure === '请求' ? ' 次请求' : ' Token');
      const cell = addCell(grid, 'heat-cell', interval(b) + ' · ' + detail, readout, 7);
      cell.dataset.state = !b.requests ? 'empty' : value === null ? 'unpriced' :
        cost && b.priced < b.requests ? 'partial' : 'known';
      if (value && peak) cell.dataset.level = String(Math.ceil(value / peak * 4));
    }
    clearReadoutOnLeave(grid, readout);
    heatBody.replaceChildren(grid, axis, readout);
  }

  function turnCount(s: LocalSummary, partial: boolean, n: number) {
    return partial && !s.completed && !s.failed && !s.interrupted ? '—' : format(n);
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
      rows.append(box('health-row', name, rail, span(format(m.requests) + ' 次', 'rail-total')));
    }
    if (!s.models.length) rows.append(span('此时间范围内没有可显示的模型响应。', 'muted'));

    const rail = box('health-rail');
    for (const [i, b] of s.points.entries()) {
      const v = s.turnBuckets[i]!;
      const outcome = v.failed ? 'failed' : v.interrupted ? 'interrupted' : v.completed ? 'completed' : '';
      const tip = outcome ? '完成 ' + v.completed + ' · 失败 ' + v.failed + ' · 中断 ' + v.interrupted : '无观测';
      const cell = addCell(rail, 'health-cell', '轮次 · ' + interval(b) + ' · ' + tip, readout);
      if (outcome) cell.dataset.state = outcome;
    }
    const total = s.completed + s.failed;
    const percent = total ? s.completed / total * 100 : null;
    const rate = span(percent === null ? '—' : s.failed && percent > 99.99 ? '>99.99%' :
      s.completed && percent < .01 ? '<0.01%' : Number(percent.toFixed(2)) + '%', 'turn-rate rail-total');
    rate.title = '轮次成功率按完成数除以完成与失败之和计算，中断单列。';
    rows.append(box('turn-row', span('轮次成功率', 'health-label'), rail, rate));
    clearReadoutOnLeave(rows, readout);
    rows.title = '按 Token 用量展示前 8 个模型。轮次按结束时间统计，同一格内优先显示失败，其次为中断。';
    const count = (n: number) => turnCount(s, partial, n);
    const counts = box('row turn-counts', span('完成 ' + count(s.completed), 'done'),
      span('失败 ' + count(s.failed), 'failed'), span('中断 ' + count(s.interrupted), 'interrupted'));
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
    if (view.state !== 'ready' || !s) {
      const message = view.state !== 'ready' ? localMessages[view.state] : period.select.value === 'cycle' ?
        '暂无有效周限额窗口，请切换时间范围。' : '暂无可核验的统计窗口。';
      requests.note.textContent = '按本机响应记录去重';
      tokens.note.textContent = '含输入与输出';
      fees.note.textContent = '按公开 API 标准价估算';
      heatBody.replaceChildren(el('p', 'muted', message));
      health.append(el('p', 'muted', message));
      return;
    }
    // Only a confirmed, in-range omission warrants an alert. Uncertainty
    // still prevents us from reporting a zero before the first usable row.
    const unknown = view.byOrigin?.unknown[period.select.value as LocalPeriod]?.requests;
    const excluded = !!unknown && (origins.select.value === 'cli' || origins.select.value === 'desktop');
    const uncertain = view.partial || !!s.pendingUsage || !!s.missingUsage || excluded;
    const known = !uncertain || s.requests > 0;
    requests.value.textContent = known ? format(s.requests) : '—';
    requests.value.title = '按有用量记录的响应 ID 去重。' +
      (known ? '含子线程 ' + format(s.children) + ' · 压缩 ' + format(s.compactions) + '，两者可能重叠。' : '') +
      (known || s.guardians ? '另计自动审核 ' + format(s.guardians) + ' 次。' : '');
    // A turn can span many responses. Its outcome cannot classify the individual requests.
    requests.note.append(
      box('request-counts', span(turnCount(s, uncertain, s.completed) + ' 轮成功', 'done'),
        span(turnCount(s, uncertain, s.failed) + ' 轮失败', 'failed')),
      box('request-counts', span((known ? format(s.requests) : '—') + ' 已记录', 'recorded'), span('重试错误 —')));
    requests.note.title = '成功和失败按轮次统计，中断另计。已记录按响应计数，本机记录未提供重试错误次数。';
    if (known) {
      tokens.value.textContent = compact(s.tokens);
      tokens.value.title = format(s.tokens) + ' Token';
      const hit = s.input ? 100 * s.cache / s.input : null;
      tokens.note.append(box('', compact(s.input) + ' 输入 / ' + compact(s.output) + ' 输出'),
        box('', '缓存命中 ', hit === null ? '—' : span(hit.toFixed(1) + '%',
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
    if (unknown) scope.append(span('有 ' + format(unknown) + ' 条响应来源未知，仅计入合并与来源未知。'));
    scope.append(span('按 ' + view.priceDate + ' API 标准价估算，实付金额以账单为准。'));
    if (s.requests) {
      spark(requests.card, s.points.map(p => p.requests));
      spark(tokens.card, s.points.map(p => p.tokens));
      spark(fees.card, s.points.map(p => p.requests ? p.cost : 0));
    }
    localHealth(s, uncertain);
  }
  function refresh(now = new Date()) {
    const key = period.select.value as LocalPeriod;
    const view = local;
    const count = key === 'latest' || key === 'week' ? 7 : key === 'month' ? 30 : key === 'today' ? 1 : 0;
    const today = date(now);
    // Keep seven consecutive dates. A reporting delay moves the endpoint,
    // never a hole inside the interval. A recorded zero is a usable endpoint.
    const last = !view && key === 'latest' && usage.state === 'ready'
      ? usage.days.findLast(d => d.startDate <= today && d.tokens !== null)?.startDate ?? today : today;
    const first = new Date(last + 'T00:00:00');
    first.setDate(first.getDate() - Math.max(0, count - 1));
    const reset = quota.state === 'ready' ? quota.windows.find(w => w.minutes === 10080)?.resetsAt : null;
    const fresh = reset && reset * 1000 > now.getTime();
    origins.label.hidden = view?.state !== 'ready' || !view.byOrigin;
    account.label.hidden = !origins.label.hidden;
    const origin = origins.label.hidden ? 'all' : origins.select.value as OriginFilter;
    let summary = view?.state === 'ready' ?
      (origin === 'all' ? view.ranges[key] : view.byOrigin?.[origin]?.[key]) : undefined;
    if (summary && key === 'cycle' && (!fresh || summary.start !== reset * 1000 - 7 * 86400000)) summary = undefined;
    const state = view?.state ?? usage.state;
    reload.disabled = state === 'loading' || state === 'identity' || state === 'idle' ||
      now.getTime() - lastRefresh[view ? 'local' : 'usage'] < 2500;
    reload.setAttribute('aria-busy', String(state === 'loading'));
    const headerKey = [key, last, Math.floor(now.getTime() / 60_000), reset, quota.state, fresh, !!view].join('/');
    if (headerKey !== lastHeader) {
      lastHeader = headerKey;
      header(now, count, first, last, reset ? reset * 1000 : null, view, summary);
    }
    const boardKey = [key, origin, view ? '' : measure, last, !!view, !!summary].join('/');
    if (boardKey !== lastBoard || measure !== lastMeasure) {
      lastMeasure = measure;
      for (const btn of measures.children) btn.setAttribute('aria-pressed', String(btn.textContent === measure));
      if (summary) localHeat(summary);
    }
    if (boardKey !== lastBoard) {
      lastBoard = boardKey;
      reload.title = view ? '刷新本机统计' : '刷新工作空间用量';
      reload.setAttribute('aria-label', reload.title);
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
      scope.replaceChildren();
      scope.hidden = true;
      health.replaceChildren(healthTitle);
      if (view) localBoard(view, summary);
      else board(first, count);
    }
  }
  return {
    update(next: QuotaView, data?: UsageView, snapshot?: LocalView) {
      quota = next;
      if (snapshot) receivedLocal = true;
      if (snapshot && (local?.state !== snapshot.state || snapshot.state === 'ready')) {
        local = snapshot;
        lastBoard = lastHeader = '';
        if (snapshot.state === 'identity') {
          lastRefresh.local = -Infinity;
          origins.select.value = 'all';
        }
      }
      if (!receivedLocal && data && (usage.state !== data.state || data.state === 'ready')) {
        local = undefined;
        usage = data;
        lastBoard = lastHeader = '';
        if (data.state === 'identity') lastRefresh.usage = -Infinity;
      }
      refresh();
    },
    reload: refreshSource,
    tick: refresh,
  };
}
