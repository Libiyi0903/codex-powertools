import { createDom } from '../shell/dom.ts';
import { segmentedControl } from '../shell/segmented-control.ts';
import { createRadarLinks } from './radar-links.ts';
import type { dashboardControls } from '../shell/dashboard-controls.ts';
import type { DashboardAction, DashboardView } from '../../contracts/dashboard.ts';
import type { describeQuota } from '../quota/quota-display.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { PersonalPreview, PersonalResetView } from '../../contracts/personal-reset.ts';
import type { RadarView, ResetEvent } from '../../contracts/reset-radar.ts';


export function mountRadar(describe: typeof describeQuota, dispatch: (action: DashboardAction) => void,
    controls: ReturnType<typeof dashboardControls>) {
  const { el, box, span, svg } = createDom();
  const { icon, button } = controls;
  function dot(fill: string, square = false) {
    const mark = svg('svg', { class: 'dot', width: 8, height: 8, fill, 'aria-hidden': 'true' });
    mark.append(square ? svg('rect', { width: 8, height: 8, rx: 2 }) : svg('circle', { cx: 4, cy: 4, r: 4 }));
    return mark;
  }
  const eventColor = { regular: 'var(--auto)', banked: 'var(--banked)', unknown: 'var(--unknown)' };
  function link(label: string, url: string) {
    const node = el('a', '', label, icon('external'));
    browser.bind(node, url);
    return node;
  }
  function provider(source: ResetEvent['source'] | null) {
    return source === 'backup' ? link('Reset Beacon', 'https://resetbeacon.com/') :
      link('Codex Resets', 'https://codex-resets.com/');
  }
  const post = (item: ResetEvent) => item.url ? link(item.observed ? '关联帖' : '原帖', item.url) : provider(item.source);
  const kind = (item: ResetEvent) => item.kind === 'regular' ? '自动重置' : item.kind === 'banked' ? '发放重置卡' : '重置类型未明';
  const day = 86400000;
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = (ms: number, seconds = false) => {
    const date = new Date(ms);
    return pad(date.getHours()) + ':' + pad(date.getMinutes()) + (seconds ? ':' + pad(date.getSeconds()) : '');
  };
  function dateKey(ms: number) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  const dateTime = (ms: number) => dateKey(ms).replaceAll('-', '/') + ' ' + clock(ms);
  function local(ms: number, now: number) {
    const d = new Date(ms);
    return (dateKey(ms) === dateKey(now) ? '今天' : (d.getFullYear() === new Date(now).getFullYear() ? '' :
      d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日') + ' ' + clock(ms);
  }
  function zone(ms: number) {
    const mins = -new Date(ms).getTimezoneOffset();
    return 'UTC' + (mins >= 0 ? '+' : '−') + Math.floor(Math.abs(mins) / 60) +
      (mins % 60 ? ':' + pad(Math.abs(mins % 60)) : '');
  }

  let radar: RadarView | undefined, personal: PersonalResetView | undefined;
  let saved: PersonalPreview | undefined;
  let quota: QuotaView = { state: 'loading' };
  let year = new Date().getFullYear(), selected = '', limit = 3, announcements = 3;
  let lastAccount = '', lastHero = '', lastStatus = '', lastManual = -Infinity;
  const sync = controls.refreshButton(() => dispatch('refresh'));
  const verify = button('核验账号', 'border', () => {
    lastManual = Date.now();
    dispatch('verify');
    tick();
  });
  const stamp = span('', 'stamp'), checked = span('', 'stamp'), error = box('warning');
  const cacheError = box('warning', '未能保存本地公共缓存，本次仍可查看同步结果。');
  const hero = el('section', 'card banner hero');
  const stats = el('section', 'stats');
  const profile = box('profile');
  const evidence = span('', 'evidence');
  const history = el('section', 'card history'), timeline = el('section', 'card timeline');
  const account = box('card account', box('row account-title', el('h2', '', '我的账号'), evidence, checked, verify), profile);
  const pane = box('radar', cacheError, error, hero, stats, history, timeline, account);
  const browser = createRadarLinks(pane);

  let countdown: ((now: number) => void) | undefined;
  const shortDate = (ms: number, now: number) => {
    const d = new Date(ms);
    return (d.getFullYear() === new Date(now).getFullYear() ? '' : d.getFullYear() + '年') +
      (d.getMonth() + 1) + '月' + d.getDate() + '日';
  };

  function timeAgo(ms: number) {
    if (ms < 60000) return '刚刚';
    if (ms < 3600000) return Math.floor(ms / 60000) + ' 分钟前';
    if (ms < day) return '约 ' + Math.round(ms / 3600000) + ' 小时前';
    return Math.floor(ms / day) + ' 天前';
  }

  function recentReset(item: ResetEvent | undefined, age: string, now: number, sample: boolean) {
    const label = box('reset-label', icon('history'), '最近一次 Codex 额度重置');
    if (sample) label.append(span('样本', 'tag'));
    const recent = box('recent-reset', label);
    if (!item) {
      recent.append(el('strong', 'plan-state', '暂无自动重置记录'));
      return recent;
    }
    const mark = el('strong', 'reset-age', age.startsWith('约 ') ? el('small', '', '约') : '', span(age.replace(/^约 /, '')));
    const at = el('time', 'reset-note', (item.observed ? '观测时间' : '公告时间') + ' · ' +
      shortDate(item.at, now) + ' ' + clock(item.at));
    at.dateTime = new Date(item.at).toISOString();
    recent.append(mark, at);
    return recent;
  }

  function scheduledClock(plan: NonNullable<RadarView['scheduled']>, due: number, now: number) {
    const date = new Date(due);
    const by = /\bby\s+(?:\d|noon|midnight|end of|eod|tomorrow|today|the end)|最晚|之前|前完成/i.test(plan.text);
    const when = el('time', 'plan-date', '预计 ' + shortDate(due, now) + '周' + '日一二三四五六'[date.getDay()] +
      ' ' + clock(due) + (by ? ' 前完成' : '') + ' (' + zone(due) + ')');
    when.dateTime = date.toISOString();
    const parts = ['时', '分', '秒'];
    const fields = parts.map(() => el('b'));
    const digits = box('digits');
    digits.setAttribute('role', 'timer');
    digits.setAttribute('aria-live', 'off');
    for (const [i, field] of fields.entries()) {
      if (i) digits.append(span(':'));
      digits.append(field);
    }
    digits.append(...parts.map(unit => el('small', '', unit)));
    const bar = el('i');
    const track = box('plan-track', bar);
    track.title = '从发布公告到预计重置时间，已经过去的时长';
    track.hidden = plan.at >= due || plan.at > now;
    const panel = box('reset-plan', span('距离预告的重置还有', 'reset-label'), digits, when, track);
    // The dashboard's clock also runs between public snapshots. Keep all nodes
    // (including the focused refresh button and announcement text) stable.
    let last = -1;
    countdown = time => {
      const seconds = Math.ceil((due - time) / 1000);
      if (seconds === last) return;
      last = seconds;
      const values = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad);
      digits.classList.toggle('long', values[0]!.length > 2);
      fields.forEach((field, i) => {
        if (field.textContent !== values[i]) field.textContent = values[i]!;
      });
      digits.setAttribute('aria-label', values.map((v, i) => v + parts[i]).join(' '));
      if (!track.hidden) bar.style.width = (time - plan.at) / (due - plan.at) * 100 + '%';
    };
    return panel;
  }

  function planNotice(label: string, title: string, note?: string) {
    const plan = box('reset-plan', span(label, 'reset-label'), el('strong', 'plan-state', title));
    if (note) plan.append(span(note, 'reset-note'));
    return plan;
  }

  function nextReset(data: RadarView, stale: boolean, now: number) {
    const s = data.scheduled;
    const card = s?.kind === 'banked';
    const label = card ? '下一次发放重置卡' : '下一次额度重置';
    if (stale || data.updatedAt == null) return planNotice(label, '等待更新', '公共消息已过期，暂无法确认安排。');
    if (s?.conflict) return planNotice(label, '时间待核实', '不同来源给出的时间不一致。');
    if (s) {
      const due = s.deadline;
      if (due == null) return planNotice(label, '具体时间未定');
      if (now >= due) return planNotice(label, '等待确认', '原计划 ' + dateTime(due) + ' (' + zone(due) + ')，尚无新记录。');
      if (card) return planNotice(label, '预计 ' + local(due, now) + ' 发放', '重置卡需要自行使用，额度不会自动恢复。');
      return scheduledClock(s, due, now);
    }
    const watch = data.watch;
    if (watch && watch.expiresAt > now) return planNotice(label, '尚未确认',
      watch.text + (watch.chance == null ? '' : ' · 来源估计 ' + watch.chance + '%'));
    return planNotice(label, '暂未公布', data.history[0]?.kind === 'banked' ?
      '最新记录为发放重置卡，需自行使用。' : undefined);
  }

  let bulletinObserver: ResizeObserver | undefined;
  let expandedBulletin = '';
  function renderBulletin(item: ResetEvent, links: HTMLElement) {
    const raw = announcementText(item.text) || '请查看来源记录。';
    const title = item.observed ? '第三方观测' : '最新公告';
    if (item.url) links.append(post(item));
    const key = JSON.stringify([item.source, item.id, raw]);
    const lines = 3;
    const body = el('p', 'bulletin', raw);
    body.id = 'pt-radar-bulletin';
    const toggle = button('', 'bulletin-toggle', () => expand(expandedBulletin !== key));
    toggle.setAttribute('aria-controls', body.id);
    toggle.hidden = true;
    function expand(open: boolean) {
      expandedBulletin = open ? key : '';
      body.style.webkitLineClamp = open ? 'unset' : String(lines);
      toggle.textContent = open ? '收起' : '展开全文';
      toggle.setAttribute('aria-expanded', String(open));
    }
    expand(expandedBulletin === key);
    // The text spans the entire row, so showing the toggle cannot change its wrapping.
    bulletinObserver = new ResizeObserver(() => {
      if (!body.clientWidth) return;
      const limit = lines * parseFloat(getComputedStyle(body).lineHeight);
      toggle.hidden = body.scrollHeight <= Math.ceil(limit);
      if (toggle.hidden && expandedBulletin === key) expand(false);
    });
    bulletinObserver.observe(body);
    return box('bulletin-row', el('span', 'bulletin-title', icon('announcement'), title),
      toggle, body, links);
  }

  function renderHero(now: number) {
    const s = radar?.scheduled;
    const watch = radar?.watch && radar.watch.expiresAt > now ? radar.watch : null;
    const due = s?.deadline;
    const late = due != null && now >= due;
    const stale = radar?.stale || (radar?.expiresAt != null && now >= radar.expiresAt);
    const statusKey = JSON.stringify([radar?.revision, stale, dateKey(now)]);
    if (statusKey !== lastStatus) {
      lastStatus = statusKey;
      stamp.hidden = !radar;
      cacheError.hidden = !radar?.cacheFailed;
      stamp.textContent = radar?.updatedAt != null ?
        (radar.source === 'backup' ? '备用源 · ' : '') + (stale ? '上次同步 ' + local(radar.updatedAt, now) :
          '更新于 ' + clock(radar.updatedAt, true)) : radar?.loading ? '正在同步…' : '';
      stamp.title = radar?.syncFailed && !stale ? '本次同步未成功，当前数据仍在有效期内。' : '';
      // The panel clock can reach the deadline before the next worker message.
      error.textContent = stale && radar?.updatedAt != null ? '' : radar?.error ?? '';
      error.hidden = !error.textContent;
    }
    const latest = radar?.history[0];
    // History is newest first. A card grant or a separate backup announcement
    // is not evidence that an automatic reset has taken place.
    const recent = radar?.history.find(event => event.kind === 'regular' && event.at <= now);
    const age = recent ? timeAgo(now - recent.at) : '';
    const signature = JSON.stringify([!!radar, radar?.source, radar?.updatedAt != null, radar?.complete,
      radar?.updatedAt == null && radar?.loading, s, stale, late, watch, dateKey(now), latest, recent, age,
      radar?.announcement, s && s.at <= now]);
    if (signature !== lastHero) {
      lastHero = signature;
      countdown = undefined;
      bulletinObserver?.disconnect();
      bulletinObserver = undefined;
      const card = s?.kind === 'banked';
      const status = !radar ? '正在加载预告…' :
        radar.updatedAt == null ? radar.loading ? '正在同步预告…' : '暂无可用数据' :
        stale ? '公共数据已过期，等待同步' : s?.conflict ? '时间待核实' : late ? '预告时间已过，等待确认' :
        s ? card ? '已安排发卡' : '已安排重置' : watch ? '可能重置' : '暂无预告';
      const intro = box('intro signal', el('h2', '', span('Codex'), ' 重置雷达'),
        span(status, 'tag' + (card ? ' banked' : '')), box('sync-time', stamp, sync.node));
      hero.classList.toggle('pending', !!(stale || s?.conflict || late));
      if (!radar || radar.updatedAt == null && !radar.history.length) {
        expandedBulletin = '';
        hero.replaceChildren(intro);
        return;
      }
      const duo = box('reset-duo', recentReset(recent, age, now, !radar.complete), nextReset(radar, stale, now));
      const item = s ?? (radar.announcement && radar.announcement.at > (latest?.at ?? 0) ? radar.announcement : latest);
      if (!item) expandedBulletin = '';
      const links = box('sources', provider(item?.source ?? radar.source));
      if (watch?.url && !stale) links.append(link('线索原帖', watch.url));
      hero.replaceChildren(intro, duo, item ? renderBulletin(item, links) : links);
    }
    countdown?.(now);
  }

  function renderProfile(now: number) {
    const model = describe(quota, now);
    const stale = personal?.checkedAt != null && (now < personal.checkedAt ||
      now >= (saved?.validUntil ?? personal.checkedAt + 900_000));
    const card = stale ? undefined : personal, first = card?.credits[0];
    const expired = stale || card?.state === 'expired' || (first?.expiresAt != null && first.expiresAt * 1000 <= now);
    const signature = JSON.stringify([quota, personal, model.items.length, expired, dateKey(now)]);
    if (lastAccount === signature) return;
    lastAccount = signature;
    const showCredits = profile.querySelector<HTMLDetailsElement>('.credit')?.open;
    profile.replaceChildren();
    const changes: string[] = [];
    if (card?.countChange) changes.push('可用卡' + (card.countChange > 0 ? '增加 ' : '减少 ') + Math.abs(card.countChange) + ' 张');
    const gauge = svg('svg', { class: 'gauge', viewBox: '0 0 80 80', fill: 'none', 'aria-hidden': 'true' });
    const windows = box('windows');
    model.items.forEach((item, i) => {
      const color = item.tone === 'critical' ? 'var(--red)' : item.tone === 'warning' ? 'var(--warning)' :
        item.minutes === 10080 ? 'var(--weekly-quota)' : 'var(--auto)';
      const circle = svg('circle', { cx: 40, cy: 40, r: 35 - i * 12, 'stroke-width': 7, stroke: color,
        pathLength: 100, transform: 'rotate(-90 40 40)' });
      circle.setAttribute('opacity', '.17');
      gauge.append(circle);
      if (item.remaining) {
        const arc = circle.cloneNode() as SVGCircleElement;
        arc.setAttribute('opacity', '1');
        arc.setAttribute('stroke-linecap', 'round');
        arc.setAttribute('stroke-dasharray', item.remaining + ' 100');
        gauge.append(arc);
      }
      const percent = el('b', item.tone, item.percent);
      const date = item.resetsAt == null ? item.reset : local(item.resetsAt * 1000, now) + ' 刷新';
      windows.append(box('window', dot(color), el('b', '', item.title), span(date), percent));
      if (card?.recovered.includes(item.minutes)) changes.push(item.title + '已回升');
    });
    if (model.items.length) profile.append(gauge, windows);
    else profile.append(box('windows', model.message));
    const failed = !!card && !['ready', 'loading', 'idle', 'expired', 'identity'].includes(card.state);
    checked.classList.toggle('failed', failed && !expired);
    const status = expired ? '已过期' : card?.state === 'network' ? '网络异常' :
      card?.state === 'identity' ? '待核验' : failed ? '核验失败' : card?.state === 'loading' ? '核验中…' : '';
    checked.textContent = [status, personal?.checkedAt == null ? '' :
      (failed ? '上次成功 ' : '上次核验 ') + local(personal.checkedAt, now)].filter(Boolean).join(' · ');
    evidence.textContent = changes.join(' · ');
    const missing = !card || card.state === 'loading' || card.state === 'idle' || card.state === 'identity' ? '待核验' : '未提供';
    const count = expired ? '待核验' : card?.availableCount == null ? missing : card.availableCount + ' 张';
    const permission = expired ? '待核验' : card?.ordinaryUsageAllowed == null ? missing : card.ordinaryUsageAllowed ? '可用' : '暂不可用';
    const info = box('info', box('pair', span('可用重置卡'), el('b', '', count)), box('pair', span('普通额度'), el('b', '', permission)));
    const expiry = card?.details === 'partial' ? '仅有部分明细' : expired ? '已到期，等待核验' :
      first?.expiresAt ? local(first.expiresAt * 1000, now) + ' 到期' : '';
    if (card?.credits.length) {
      const arrow = svg('svg', { class: 'disclosure', width: 4.75, height: 15, fill: 'currentColor', 'aria-hidden': 'true' });
      arrow.append(svg('path', { d: 'M.7 7h1.5l2.4 2.5L2.2 12H.7l2.4-2.5Z' }));
      const details = el('details', 'credit', el('summary', '', icon('card'), expiry || '发放明细', arrow));
      if (showCredits) details.open = true;
      for (const entry of card.credits) details.append(el('p', '', dateTime(entry.grantedAt * 1000) + ' 发放 · ' +
        (entry.expiresAt === null ? '无到期日' : dateTime(entry.expiresAt * 1000) + ' 到期')));
      info.append(details);
    } else if (expiry) info.append(span(expiry));
    profile.append(info);
  }

  function renderStats(data: RadarView, now: number) {
    const { stats: values, history: rows } = data;
    const auto = rows.filter(item => item.kind === 'regular').length;
    const cards = rows.filter(item => item.kind === 'banked').length;
    const known = data.complete || rows.length > 0;
    const days = (ms: number | null) => ms == null ? '—' : (ms / day).toFixed(1);
    const interval = box('card stat',
      box('row', el('h2', 'fill', '平均记录间隔' + (data.complete ? '' : ' · 样本')), icon('clock')),
      box('value', el('strong', values.averageMs == null ? 'missing-value' : '', days(values.averageMs)), '天'),
      span('最长间隔 ' + days(values.longestMs) + ' 天', 'bottom'));
    const track = box('track'), legend = box('legend');
    for (const [name, n, color] of [['自动重置', auto, eventColor.regular], ['发放重置卡', cards, eventColor.banked],
      ['类型未明', rows.length - auto - cards, eventColor.unknown]] as const) {
      if (!known || (name === '类型未明' && !n)) continue;
      if (n) {
        const part = el('i');
        part.style.flex = String(n);
        part.style.background = color;
        track.append(part);
      }
      legend.append(el('span', '', dot(color, color === eventColor.banked), name + ' ' + n));
    }
    const total = box('card stat', box('row', el('h2', 'fill', data.complete ? '累计记录' : '累计记录 · 样本'), icon('layers')),
      box('value', el('strong', known ? '' : 'missing-value', known ? String(values.count) : '—'), '条'),
      box('bottom', track, legend));
    const countMonth = (end: number) => rows.filter(item => item.at <= end && item.at > end - 30 * day).length;
    const current = countMonth(now), previous = countMonth(now - 30 * day);
    const value = box('value', el('strong', known ? '' : 'missing-value', known ? String(current) : '—'), '条');
    if (data.complete) value.append(span(current === previous ? '与上期持平' :
      '比上期' + (current > previous ? '多 ' : '少 ') + Math.abs(current - previous) + ' 条', 'period-change'));
    const month = box('card stat', box('row', el('h2', 'fill', data.complete ? '近 30 天' : '近 30 天 · 样本'), icon('calendar')),
      value, span(data.complete ? '前 30 天共 ' + previous + ' 条' : '前 30 天记录 ' + (previous || '—') + ' 条', 'bottom'));
    stats.replaceChildren(interval, total, month);
  }

  // Build in local calendar days, not 24-hour increments across DST changes.
  function calendar(rows: ResetEvent[]) {
    const byDay = new Map<string, ResetEvent[]>();
    for (const item of rows) {
      const key = dateKey(item.at);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key)!.push(item);
    }
    const prev = button('', 'flat', () => { year--; select(''); }, 'back');
    const next = button('', 'flat', () => { year++; select(''); }, 'next');
    prev.setAttribute('aria-label', '上一年');
    next.setAttribute('aria-label', '下一年');
    prev.disabled = !rows.length || year <= new Date(rows.at(-1)!.at).getFullYear();
    next.disabled = year >= new Date().getFullYear();
    const yearPicker = box('year', prev, el('b', '', year + ' 年'), next);
    const grid = box('grid');
    const weekdays = box('weekdays', ...['', '一', '', '三', '', '五', '', '日'].map(s => span(s)));
    const start = new Date(year, 0, 1, 12);
    const offset = (start.getDay() + 6) % 7;
    let count = 0, column = 0;
    for (let i = 0; i < 366; i++) {
      const date = new Date(year, 0, i + 1, 12);
      if (date.getFullYear() !== year) break;
      const key = dateKey(date.getTime()), items = byDay.get(key);
      column = Math.floor((i + offset) / 7) + 1;
      if (date.getDate() === 1) {
        const month = span(date.getMonth() + 1 + '月', 'month');
        month.style.gridArea = '1 / ' + column;
        grid.append(month);
      }
      const cell = items ? button('', 'cell', () => select(selected === key ? '' : key)) : span('', 'cell');
      cell.style.gridArea = ((i + offset) % 7 + 2) + ' / ' + column;
      if (items) {
        count += items.length;
        cell.dataset.kind = items.some(x => x.kind === 'banked') ? 'banked' : items[0]!.kind;
        cell.setAttribute('aria-pressed', String(selected === key));
        cell.title = key + ' · ' + items.map(kind).join('、');
        cell.setAttribute('aria-label', cell.title);
      } else if (key > dateKey(Date.now())) cell.classList.add('future');
      grid.append(cell);
    }
    grid.style.gridTemplateColumns = 'repeat(' + column + ', minmax(0, 1fr))';
    const yearly = !rows.length && !radar?.complete ? '等待历史记录' : '本年收录 ' + count + ' 次';
    const label = (type: ResetEvent['kind'], text: string) => el('span', type, dot(eventColor[type], true), text);
    const legend = box('legend', span(yearly, 'fill'), label('regular', '自动重置'), label('banked', '发放重置卡'));
    if (rows.some(e => e.kind === 'unknown')) legend.append(label('unknown', '类型未明'));
    const wrapper = box('calendar', weekdays, grid);
    const scroller = box('heatmap', wrapper);
    return { yearPicker, scroller, legend };
  }

  let postKind: 'regular' | 'banked' | 'all' = 'all';
  // Keep the controls mounted so filtering preserves focus and the moving selection.
  const choices = segmentedControl('公告类型', { all:'全部', regular:'自动重置', banked:'重置卡' }, filterPosts);
  const posts = box('posts');
  timeline.append(box('row', el('h2', 'fill', '重置公告'), choices.node), posts);

  function select(key: string) {
    selected = key;
    limit = announcements = 3;
    postKind = 'all';
    if (radar) {
      renderHistory(radar);
      renderTimeline(radar);
    }
  }
  function filterPosts(key: typeof postKind) {
    if (selected) select('');
    postKind = key;
    announcements = 3;
    if (radar) renderTimeline(radar);
  }
  function renderHistory(data: RadarView) {
    const rows = data.history;
    const previous = history.querySelector('.heatmap')?.scrollLeft;
    const { yearPicker, scroller, legend } = calendar(rows);
    const sources = box('sources');
    for (const item of new Set(rows.map(e => e.source))) sources.append(provider(item));
    const title = box('row fill', el('h2', '', 'Codex 重置历史'), sources);
    if (!data.complete) title.append(span('已收录样本 · 非全量', 'muted'));
    const head = box('row history-head', title, yearPicker);
    const entries = selected ? rows.filter(item => dateKey(item.at) === selected) : rows;
    const list = box('list');
    if (selected) list.append(box('row', el('b', 'fill', selected), button('清除筛选', 'flat', () => select(''))));
    for (const item of entries.slice(0, limit)) {
      list.append(box('record', span(dateTime(item.at)), span(kind(item), item.kind),
        span(item.observed ? '第三方观测' : '公告记录'), post(item)));
    }
    if (!entries.length) list.append(span('暂无记录'));
    if (entries.length > limit || limit > 3) list.append(button(entries.length > limit ? '查看更多记录' : '收起记录', 'more',
      () => { limit = entries.length > limit ? limit + 10 : 3; renderHistory(data); }));
    history.replaceChildren(head, scroller, legend, list);
    scroller.scrollLeft = previous ?? scroller.scrollWidth;
  }
  // Apply the same cleanup to cached and fresh text in the hero and timeline.
  function announcementText(text: string) {
    return text.replace(/https?:\/\/t\.co\/[\w-]*\/?(?:[?#][\w%&=+#/-]+)?/gi, '')
      .replace(/[ \t]{2,}/g, ' ').replace(/ +([，。！？、；：,.!;:])/g, '$1').trim();
  }
  function renderTimeline(data: RadarView) {
    const items = [...data.history];
    if (data.announcement) items.push(data.announcement);
    const plan = data.scheduled;
    if (plan) items.push(plan);
    items.sort((a, b) => b.at - a.at);
    choices.set(postKind);
    const filtered = items.filter(item => (!selected || dateKey(item.at) === selected) &&
      (postKind === 'all' || postKind === item.kind));
    posts.replaceChildren();
    if (selected) posts.append(box('row', selected, button('清除日期', 'flat', () => select(''))));
    for (const item of filtered.slice(0, announcements)) {
      const tag = item === plan ? '预告' : item.observed ? '第三方观测' : '公告记录';
      const meta = box('meta', el('b', '', kind(item)), span(tag), span(dateTime(item.at), 'fill'));
      if (item.url) meta.append(post(item));
      const text = announcementText(item.text);
      const entry = box('post ' + item.kind, dot(eventColor[item.kind]), meta);
      posts.append(entry);
      if (!text && item.url) continue;
      const body = el('p', '', text || (item.observed ? '来源仅提供观测时间。' : '请查看来源记录。'));
      entry.append(body);
      if (text.length > 220) {
        const preview = text.slice(0, 220) + '…';
        body.textContent = preview;
        const expand = button('展开', 'flat', () => {
          const collapsed = body.textContent === preview;
          body.textContent = collapsed ? text : preview;
          expand.textContent = collapsed ? '收起' : '展开';
        });
        entry.append(expand);
      }
    }
    if (!filtered.length) posts.append(el('p', '', '暂无公告或观测记录。'));
    if (filtered.length > announcements || announcements > 3) {
      posts.append(button(filtered.length > announcements ? '查看更多公告' : '收起公告', 'more',
        () => { announcements = filtered.length > announcements ? announcements + 10 : 3; renderTimeline(data); }));
    }
  }

  let lastStats = '';
  function tick() {
    const now = Date.now();
    renderHero(now);
    renderProfile(now);
    sync.update('同步雷达', !!radar?.loading, !radar, '同步公共预告和历史记录，遵循数据源缓存周期');
    verify.disabled = now - lastManual < 2500;
    const signature = radar?.revision + '/' + Math.floor(now / 60000);
    if (radar && lastStats !== signature) {
      lastStats = signature;
      renderStats(radar, now);
    }
  }
  function clearAccount(visible: boolean) {
    saved = personal = undefined;
    quota = { state: 'loading' };
    lastManual = -Infinity;
    if (visible) renderProfile(Date.now());
    else {
      profile.replaceChildren();
      checked.textContent = evidence.textContent = lastAccount = '';
    }
  }
  function close() {
    browser.reset();
    bulletinObserver?.disconnect();
    bulletinObserver = undefined;
    expandedBulletin = '';
    const summary = saved;
    clearAccount(false);
    saved = summary;
    lastHero = lastStatus = lastStats = '';
    countdown = undefined;
    history.replaceChildren();
    posts.replaceChildren();
    stats.replaceChildren();
    hero.replaceChildren();
  }
  function resetSelection() {
    selected = '';
    postKind = 'all';
    limit = announcements = 3;
    year = new Date().getFullYear();
    if (expandedBulletin) {
      expandedBulletin = lastHero = '';
      renderHero(Date.now());
    }
    if (history.childElementCount) {
      history.replaceChildren();
      renderPublic();
    }
  }
  function open() {
    resetSelection();
    quota = { state: 'loading' };
    personal = saved && { ...saved, credits: [], details: 'missing', recovered: [], countChange: null };
  }
  function renderPublic(previous?: RadarView) {
    stats.hidden = history.hidden = timeline.hidden = !radar;
    if (!radar) return;
    const newHistory = !previous || JSON.stringify(previous.history) !== JSON.stringify(radar.history);
    if (newHistory || previous?.complete !== radar.complete) renderHistory(radar);
    if (newHistory || JSON.stringify([previous?.scheduled, previous?.announcement]) !==
        JSON.stringify([radar.scheduled, radar.announcement])) renderTimeline(radar);
  }
  function preload(next: RadarView, visible: boolean) {
    if (radar && next.revision <= radar.revision) return;
    const previous = radar;
    radar = next;
    if (visible || hero.childElementCount) renderPublic(previous);
  }
  return {
    pane, tick, open, close, clearAccount, resetSelection, preload, revision: () => radar?.revision,
    show() { if (!hero.childElementCount) renderPublic(); },
    remember(next?: PersonalPreview) {
      saved = next;
      if (!next) personal = undefined;
    },
    update(view: DashboardView) {
      personal = view.personal;
      quota = view.quota;
    },
  };
}
