import type { TaskRow, TaskView } from '../../backend/task-center/index.ts';

export type TaskActions = {
  locate?: (handle: string) => boolean | Promise<boolean>;
  openAttention?: () => void;
};

// Serialized with Function.toString(). The shell supplies a dedicated pane
// and an optional, unique, visible sidebar slot outside its shadow root.
export function mountTaskCenter(root: HTMLElement, actions: TaskActions = {}) {
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  function button(cls: string, name: string) {
    const b = el('button', cls, name);
    b.type = 'button';
    return b;
  }
  const states = { running: '运行中', input: '待回复', approval: '待审批', child: '等待子任务',
    blocked: '明确阻塞', tool: '命令执行中', unknown: '未知', completed: '已完成', failed: '已失败', interrupted: '已中断' };
  const gaps = { offline: '已断连', stale: '核验已过期', conflict: '来源冲突', missing: '信号不全', clock: '时间异常' };
  const reasons = { approval: '待审批已满 5 分钟', input: '待回复已满 5 分钟',
    stalled: '长时间无可见进展', blocked: '明确阻塞' };
  const sources = { local: '本机', dot: 'Dot' };
  const ended = (r: TaskRow) => ['completed','interrupted','failed'].includes(r.state);
  const num = (n: number | null) => n === null ? '—' : n.toLocaleString('zh-CN');
  function tokens(n: number | null) {
    if (n === null || n < 1000) return num(n);
    const scale = n >= 1e9 ? 3 : n >= 1e6 ? 2 : 1;
    return (n / 1000 ** scale).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' KMB'[scale];
  }
  function duration(value: number | null) {
    if (value === null) return '—';
    if (value > 0 && value < 1000) return '<1 秒';
    const s = Math.floor(value / 1000);
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分' + (s % 60 ? ' ' + s % 60 + ' 秒' : '');
    return Math.floor(s / 3600) + ' 时 ' + Math.floor(s % 3600 / 60) + ' 分';
  }
  const time = (n?: number) => n === undefined ? '—' : new Date(n).toLocaleString('zh-CN', {hour12:false});
  const page = el('section', 'pt-tasks');
  page.setAttribute('aria-label', '任务分析');
  const style = el('style');
  style.textContent = `
    .pt-tasks{container:taskpage / inline-size;color:var(--ink,CanvasText);font:inherit;font-variant-numeric:tabular-nums;
      --tc-line:var(--line,color-mix(in srgb,currentColor 14%,transparent));--tc-muted:var(--muted,GrayText);
      --tc-mark:var(--warning,light-dark(#935309,#ffc475));--tc-paper:var(--paper,Canvas)}
    .pt-tasks *{box-sizing:border-box;min-width:0}
    .pt-tasks :is(h1,p){margin:0}
    .pt-tasks h1{font-size:var(--text-display,24px);line-height:1.3}
    .pt-tasks .tc-meta,.pt-tasks .tc-head,.pt-tasks .tc-evidence{color:var(--tc-muted);font-size:12px}
    .pt-tasks .tc-meta{margin-top:4px;overflow-wrap:anywhere}
    .pt-tasks .tc-filters,.pt-tasks .tc-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:16px 0}
    .pt-tasks .tc-summary{gap:6px 20px;font-size:13px}
    .pt-tasks .tc-summary strong{font-weight:600}
    .pt-tasks select{background:var(--tc-paper);color:inherit;max-width:100%;font:inherit;font-size:13px;
      padding:6px 9px;border:1px solid var(--tc-line);border-radius:9px;cursor:pointer}
    .pt-tasks button{cursor:pointer;display:inline-flex;justify-content:center;align-items:center;margin:0;
      color:inherit;font:inherit;border:none;background:none;border-radius:7px;padding:4px}
    .pt-tasks button:hover:enabled{background:var(--pale,color-mix(in srgb,currentColor 7%,transparent))}
    .pt-tasks :is(select,button):focus-visible{outline:2px solid var(--blue,Highlight);outline-offset:1px}
    .pt-tasks .tc-grid{display:grid;grid-template-columns:minmax(135px,2fr) minmax(108px,1.25fr) repeat(2,minmax(76px,1fr))
      minmax(54px,.65fr) minmax(60px,.8fr);align-items:center;gap:8px 12px;padding:14px 16px;font-size:13px;overflow-wrap:anywhere}
    .pt-tasks .tc-grid>:nth-child(n+3){text-align:right}
    .pt-tasks .tc-head{padding-block:7px;font-size:12px}
    .pt-tasks .tc-entry{border-top:1px solid var(--tc-line);background:var(--tc-paper)}
    .pt-tasks .tc-list{border-radius:14px;border:1px solid var(--tc-line);overflow:clip}
    .pt-tasks .tc-list:empty{display:none}
    .pt-tasks .tc-list>.tc-entry:first-child{border-top:none}
    .pt-tasks .tc-ident{display:flex;align-items:center;gap:6px}
    .pt-tasks .tc-arrow{width:26px;height:28px;font-size:18px;flex:none}
    .pt-tasks .tc-name{padding:1px 0;display:block;text-align:left;max-width:100%;overflow:hidden;text-overflow:ellipsis;
      font-weight:600;white-space:nowrap;color:var(--blue,LinkText)}
    .pt-tasks .tc-name:disabled{opacity:1;color:inherit;cursor:default}
    .pt-tasks .tc-mark,.pt-tasks .tc-error{color:var(--tc-mark);font-weight:600}
    .pt-tasks .tc-evidence{background:var(--pale,color-mix(in srgb,currentColor 5%,transparent));padding:12px 16px;
      line-height:1.9;overflow-wrap:anywhere}
    .pt-tasks .tc-children{padding-inline-start:12px}
    .pt-tasks .tc-children .tc-children{padding-inline-start:0}
    .pt-tasks [hidden],.pt-tasks .tc-mini{display:none}
    .pt-tasks .tc-empty{padding:24px 8px;text-align:center;color:var(--tc-muted)}
    @container taskpage (max-width:740px){
      .pt-tasks .tc-head{display:none}
      .pt-tasks .tc-grid:not(.tc-head){grid-template-columns:repeat(4,minmax(0,1fr));padding:12px;gap:12px 6px}
      .pt-tasks .tc-grid>:nth-child(1){grid-column:span 3}
      .pt-tasks .tc-grid>:nth-child(2){text-align:right}
      .pt-tasks .tc-grid>:nth-child(n+3){text-align:start}
      .pt-tasks .tc-mini{display:block;font-size:11px;color:var(--tc-muted)}
    }
    @container taskpage (max-width:395px){
      .pt-tasks .tc-grid:not(.tc-head){grid-template-columns:repeat(2,minmax(0,1fr))}
      .pt-tasks .tc-grid>:nth-child(1),.pt-tasks .tc-grid>:nth-child(2){grid-column:span 2;text-align:start}
      .pt-tasks .tc-filters select{flex:1 1 40%}
    }`;
  const description = el('p','tc-meta','当前工作空间 · 当前成员 · 仅统计已发现的任务');
  const local = el('p','tc-meta'), dot = el('p','tc-meta');
  const summary = el('div','tc-summary');
  const controls = el('div','tc-filters');
  const empty = el('p','tc-empty'), error = el('p','tc-error');
  error.setAttribute('role','status');
  const headings = ['任务','当前状态','已历时','等待用户','响应','Token'];
  const head = el('div','tc-head tc-grid');
  head.setAttribute('aria-hidden','true');
  head.append(...headings.map(title => el('span','',title)));
  const list = el('div','tc-list');
  const filters = (name: string, choices: Record<string,string>) => {
    const node = el('select');
    node.setAttribute('aria-label', name);
    for (const [value, text] of Object.entries(choices)) {
      const option = el('option','',text);
      option.value = value;
      node.append(option);
    }
    node.onchange = draw;
    controls.append(node);
    return node;
  };
  const group = filters('范围',{all:'全部任务', attention:'需关注', live:'进行中', ended:'最近结束'});
  const source = filters('来源',{all:'全部来源', ...sources});
  const project = filters('项目',{'':'全部项目'});
  const state = filters('状态',{all:'全部状态', ...states});
  const sort = filters('排序',{default:'需关注优先', userMs:'等待最长', elapsedMs:'历时最长', tokens:'Token 最多', responses:'响应最多'});
  page.append(style, el('h1','','任务分析'), description, local, dot, summary, controls, error, head, list, empty);
  let view: TaskView | undefined;
  let disposed = false;
  let operation = 0;
  const badge = button('','');
  badge.style.cssText = 'font:inherit;font-size:12px;border:0;border-radius:9px;padding:4px 8px;cursor:pointer;' +
    'background:color-mix(in srgb,currentColor 8%,transparent);color:inherit;white-space:nowrap;-webkit-app-region:no-drag';
  function showAttention() {
    if (disposed || !view) return;
    group.value = 'attention';
    source.value = state.value = 'all';
    project.value = '';
    draw();
  }
  badge.onclick = () => {
    if (!view?.sidebarCount || !badge.isConnected) return;
    showAttention();
    actions.openAttention?.();
  };

  const nodes = new Map<string, ReturnType<typeof makeRow>>();
  function makeRow(handle: string) {
    const outer = el('article','tc-entry');
    const line = el('div','tc-grid'), ident = el('div','tc-ident');
    const arrow = button('tc-arrow','▸'), name = button('tc-name',''), info = el('div'), origin = el('div','tc-meta');
    const status = el('div'), values = headings.slice(2).map(text => {
      const cell = el('div'), value = el('span');
      cell.append(el('span','tc-mini',text), value);
      return {cell,value};
    });
    const detail = el('div'), proof = el('div','tc-evidence'), children = el('div','tc-children');
    info.append(name, origin);
    ident.append(arrow, info);
    line.append(ident, status, ...values.map(c => c.cell));
    detail.append(proof, children);
    outer.append(line, detail);
    detail.hidden = true;
    arrow.setAttribute('aria-expanded','false');
    arrow.onclick = () => {
      detail.hidden = !detail.hidden;
      arrow.textContent = detail.hidden ? '▸' : '▾';
      arrow.setAttribute('aria-expanded', String(!detail.hidden));
    };
    name.onclick = async () => {
      if (disposed || name.disabled || !name.isConnected || !actions.locate || !nodes.has(handle)) return;
      const ticket = ++operation;
      let ok = false;
      try { ok = await actions.locate(handle); } catch { /* no private host errors in the page */ }
      if (ticket === operation && nodes.has(handle)) {
        error.textContent = ok ? '' : '未能安全定位，请在原生活动视图中打开会话。';
      }
    };
    function render(row: TaskRow) {
      arrow.setAttribute('aria-label',row.title + ' 的判断依据与子任务');
      name.textContent = row.title;
      name.disabled = !row.target || !actions.locate;
      name.setAttribute('aria-label',row.title + (name.disabled ? '，无法直接定位' :
        row.target === 'parent' ? '，定位到父会话' : '，定位到原会话'));
      origin.textContent = [sources[row.source], row.project, ...(row.mirrored ? ['已合并镜像'] : []),
        ...(row.relation !== 'verified' ? [row.relation === 'thread-only' ? '仅线程状态' : '关联未核实'] : [])].join(' · ');
      const long = row.state === 'tool' && (row.stateMs ?? 0) >= 600000;
      const current = row.gap ? '未知 · ' + gaps[row.gap] : long ? '长命令执行中' : states[row.state];
      const sub = row.children.find(c => c.attention);
      status.className = row.attention ? 'tc-mark' : '';
      status.replaceChildren(el('div','',current));
      if (row.reason && row.reason !== 'blocked') status.append(el('div','', reasons[row.reason]));
      if (sub) status.append(el('div','', '子任务需关注 · ' + sub.title));
      if (row.stateMs !== null && !['running','unknown'].includes(row.state)) {
        status.append(el('div','tc-meta',duration(row.stateMs)));
      }
      const metrics = [(row.observedOnly && row.elapsedMs !== null ? '已观察 ' : '') + duration(row.elapsedMs),
        duration(row.userMs), num(row.responses), tokens(row.tokens)];
      for (const [i, {cell,value}] of values.entries()) {
        value.textContent = metrics[i]!;
        cell.setAttribute('aria-label',headings[i+2] + ' ' + metrics[i]);
      }
      const details = [
        sources[row.source] + ' · 最近采样 ' + time(row.observed) + ' · ' + current,
        '已证实运行 ' + duration(row.runMs) + ' · 等待子任务 ' + duration(row.childMs) + ' · 未知 ' + duration(row.unknownMs),
        '已结束工具耗时 ' + duration(row.toolsMs) + ' · 最近进展 ' + time(row.progress ?? undefined),
      ];
      if (!row.gap && !ended(row) && (!row.completeSignals || (row.state === 'running' && row.progress === null))) {
        details.push('进展信息不足，无法判断是否长时间无进展。');
      }
      if (row.plan) details.push('计划内完成 ' + num(row.plan.done) + ' / ' + num(row.plan.total));
      if (row.reason === 'stalled') details.push('至少 10 分钟无可见进展，已间隔至少 30 秒复核两次。');
      if (row.reason === 'input' || row.reason === 'approval') details.push(reasons[row.reason] + '，请回原会话处理。');
      if (row.children.length) {
        details.push('已核实子任务 ' + num(row.children.filter(ended).length) + ' / ' + num(row.children.length) + ' 已结束',
          '含子任务 · 运行覆盖 ' + duration(row.inclusive.runMs) + ' · 响应 ' + num(row.inclusive.responses) +
          ' · Token ' + tokens(row.inclusive.tokens));
      }
      if (name.disabled) details.push('请从原生活动视图查看会话。');
      else if (row.target === 'parent') details.push('仅可定位到父会话，请在原生详情查看子任务。');
      proof.replaceChildren(...details.map(d => el('p','',d)));
    }
    return {outer, children, render};
  }

  function draw() {
    if (!view || disposed) return;
    const used = new Set<string>();
    const matches = (r: TaskRow): boolean => (
      (group.value === 'all' || (group.value === 'attention' && r.attention) ||
        (group.value === 'ended' && ended(r)) || (group.value === 'live' && !ended(r) && r.state !== 'unknown')) &&
      (source.value === 'all' || r.source === source.value) && (!project.value || r.project === project.value) &&
      (state.value === 'all' || state.value === r.state)
    ) || r.children.some(matches);
    const priority = (r: TaskRow) => r.attention ? 0 : ended(r) ? 3 : r.state === 'unknown' ? 2 : 1;
    function order(a: TaskRow, b: TaskRow) {
      const field = sort.value;
      if (field === 'elapsedMs' || field === 'userMs' || field === 'responses' || field === 'tokens') {
        return (b[field] ?? -1) - (a[field] ?? -1);
      }
      return priority(a) - priority(b) || (ended(a) ? b.observed - a.observed : (b.userMs ?? 0) - (a.userMs ?? 0));
    }
    function place(parent: HTMLElement, rows: TaskRow[]) {
      for (const [i, row] of rows.entries()) {
        const node = nodes.get(row.handle) ?? makeRow(row.handle);
        nodes.set(row.handle, node);
        used.add(row.handle);
        node.render(row);
        const before = parent.children.item(i);
        if (before !== node.outer) {
          const container = parent as HTMLElement & { moveBefore?: (child: Node, next: Node | null) => void };
          if (node.outer.isConnected && container.isConnected && container.moveBefore) {
            container.moveBefore(node.outer,before);
          } else parent.insertBefore(node.outer,before);
        }
        place(node.children, row.children);
      }
    }
    const filtered = view.rows.filter(matches).sort(order);
    place(list, filtered);
    for (const [id,node] of nodes) {
      if (!used.has(id)) {node.outer.remove(); nodes.delete(id);}
    }
    empty.hidden = !!filtered.length;
    head.hidden = !filtered.length;
    empty.textContent = view.rows.length ? '暂无匹配任务' : '暂无已核实的任务';
  }

  function clear() {
    operation++;
    view = undefined;
    nodes.clear();
    error.textContent = local.textContent = dot.textContent = '';
    list.replaceChildren();
    summary.replaceChildren();
    for (const select of [group, source, project, state, sort]) select.selectedIndex = 0;
    while (project.options.length > 1) project.remove(1);
    badge.remove();
    page.remove();
    root.replaceChildren();
  }

  function update(next: TaskView | null, slot?: HTMLElement | null) {
    if (disposed) return;
    if (!next || next.version !== 1 || next.status !== 'ready') {
      clear();
      if (next?.version === 1 && next.status === 'identity') root.append(el('p','','身份待核实'));
      return;
    }
    if (page.parentElement !== root) root.replaceChildren(page);
    view = next;
    const coverage = {partial:'部分可见', unavailable:'暂不可用', verified:'已核验'};
    for (const s of ['local','dot'] as const) {
      const c = next.coverage[s];
      const parts = [sources[s], coverage[c.status]];
      if (c.windows !== undefined) parts.push(num(c.windows) + ' 窗口');
      if (c.panes !== undefined) parts.push(num(c.panes) + ' 窗格');
      parts.push('最近核验 ' + time(c.observed));
      (s === 'local' ? local : dot).textContent = parts.join(' · ');
    }
    const total = next.totals;
    summary.replaceChildren(...['需关注 ' + num(next.attentionCount), '完成 ' + num(total.completed),
      '失败 ' + num(total.failed), '中断 ' + num(total.interrupted), '去重响应 ' + num(total.responses),
      'Token ' + tokens(total.tokens), ...(total.excluded ? ['未计入 ' + num(total.excluded)] : []),
      ...(next.rows.length && (total.tokens === null || total.responses === null) ? ['用量信息不全'] : [])]
      .map((text,i) => el('strong',!i && next.attentionCount ? 'tc-mark' : '',text)));
    const projects = new Set<string>();
    function collect(row: TaskRow) {
      projects.add(row.project);
      row.children.forEach(collect);
    }
    next.rows.forEach(collect);
    for (const item of Array.from(project.options)) if (item.value && !projects.has(item.value)) item.remove();
    for (const name of [...projects].sort()) {
      if (Array.from(project.options).some(o => o.value === name)) continue;
      const item = el('option','',name);
      item.value = name;
      project.append(item);
    }
    if (next.sidebarCount > 0 && actions.openAttention && slot?.isConnected &&
        !slot.closest('[hidden],[inert],[aria-hidden="true"],[data-sidebar-collapsed="true"]') &&
        slot.getBoundingClientRect().width >= 80) {
      badge.textContent = '需关注 ' + num(next.sidebarCount);
      badge.setAttribute('aria-label','任务分析，' + badge.textContent);
      if (badge.parentElement !== slot) slot.append(badge);
    } else badge.remove();
    draw();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clear();
    badge.onclick = null;
  }
  return {update, dispose, showAttention};
}
