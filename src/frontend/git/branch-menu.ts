import type { GitAction, GitView } from '../../contracts/git.ts';
import type { overlapsNative } from '../shell/composer-toolbar-placement.ts';

// Serialized into the isolated world. All dynamic strings are text nodes.
// Only this shadow tree handles Git input. Never inspect the native draft.
export function mountGit(owner: HTMLElement, metrics: HTMLElement, css: string,
    send: (action: Omit<GitAction, 'seq'>) => number, overlap: typeof overlapsNative) {
  function html<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', value = '') {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (value) el.textContent = value;
    return el;
  }
  const paths = {
    folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
    branch: 'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 0c0 8-9 3-10 7',
    down: 'M5 9l7 7 7-7', close: 'M6 6l12 12M6 18 18 6',
    check: 'M4 12l5 5L20 6', lock: 'M5 10h14v11H5zm3 0V7a4 4 0 0 1 8 0v3',
    info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 16v-5m0-3v-.1',
  };
  function icon(key: keyof typeof paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '1.85', 'aria-hidden': 'true' })) {
      svg.setAttribute(k, v);
    }
    path.setAttribute('d', paths[key]);
    svg.append(path);
    return svg;
  }
  function button(key: string, css: string, label: string, symbol?: keyof typeof paths) {
    const b = html('button', css);
    b.type = 'button';
    b.dataset.git = key;
    b.setAttribute('aria-label', label);
    b.title = label;
    if (symbol) b.append(icon(symbol));
    return b;
  }
  const host = html('span');
  host.dataset.codexPowertoolsGit = '';
  host.style.cssText = 'position:fixed;display:block;width:max-content;pointer-events:auto;z-index:2;visibility:hidden';
  const shadow = host.attachShadow({ mode: 'closed' });
  const abort = new AbortController();
  const { signal } = abort;
  const strip = html('div', 'git-strip');
  const folder = button('folder', 'git-key', '打开工作目录', 'folder');
  const folderText = html('span');
  folder.append(folderText);
  const divider = html('i', 'git-divider');
  const trigger = button('branches', 'git-key', '查看本地分支', 'branch');
  const branchText = html('span');
  trigger.append(branchText, icon('down'));
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  strip.append(folder, divider, trigger);
  const panel = html('section', 'git-menu');
  panel.hidden = true;
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'git-title');
  const popover = typeof panel.showPopover === 'function';
  if (popover) panel.popover = 'manual';
  const heading = html('div', 'git-heading');
  const title = html('strong');
  title.id = 'git-title';
  const close = button('close', 'git-icon', '关闭分支菜单', 'close');
  heading.append(title, close);
  const repoKey = button('repo', 'git-repo', '选择仓库', 'folder');
  const repoText = html('span');
  repoKey.append(repoText, icon('down'));
  const list = html('div', 'git-list');
  const status = html('div', 'git-status');
  status.setAttribute('role', 'status');
  const summary = html('div', 'git-summary');
  const note = html('div', 'git-note', '切换将更新工作区文件。确认后会再次检查任务、改动和工作树占用。');
  const actions = html('div', 'git-actions');
  const cancel = button('cancel', '', '取消');
  const confirm = button('confirm', '', '确认切换');
  cancel.textContent = '取消';
  confirm.textContent = '确认切换';
  actions.append(cancel, confirm);
  panel.append(heading, repoKey, status, list, summary, note, actions);
  shadow.append(html('style', '', css), strip, panel);
  owner.append(host);

  let data: GitView;
  let choosing = false;
  let last = '';
  let sent = 0;
  const pageSize = 80;
  let limit = pageSize;
  let previousFocus: HTMLElement | undefined;
  const waiting = () => sent > data.seq || (sent === data.seq && data.waiting && sent !== 0);
  function resetList() {
    limit = pageSize;
    list.scrollTop = 0;
  }
  function request(kind: GitAction['kind'], id?: string) {
    sent = send({ kind, id });
    if (!panel.hidden) render();
  }
  function hide(back = false) {
    if (panel.hidden) return;
    const focused = document.activeElement === host;
    panel.hidden = true;
    if (popover && panel.matches(':popover-open')) panel.hidePopover();
    trigger.setAttribute('aria-expanded', 'false');
    request('close');
    last = '';
    choosing = false;
    if (back && focused) (previousFocus?.isConnected ? previousFocus : trigger).focus({ preventScroll: true });
    previousFocus = undefined;
  }
  function show() {
    if (!panel.hidden) return hide(true);
    previousFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body &&
      document.activeElement !== host ? document.activeElement : trigger;
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    if (popover && !panel.matches(':popover-open')) panel.showPopover();
    resetList();
    request('list');
  }
  function statusLine(message: string, tone = '') {
    status.hidden = !message;
    status.dataset.tone = tone;
    status.replaceChildren(icon(tone === 'ok' ? 'check' : 'info'), html('span', '', message));
  }
  function renderList() {
    const choices = choosing || !data.selected;
    const rows = choices ?
      data.choices.map(item => ({ ...item, name: item.label, path: item.path, selected: item.id === data.selected, busy: false, unsafe: false })) :
      (data.branches ?? []).map(item => ({ ...item, path: item.occupied, selected: item.name === data.head, busy: !!item.occupied, unsafe: !!item.unsafe }))
        .sort((a, b) => Number(b.selected) - Number(a.selected) || Number(a.busy) - Number(b.busy));
    const pos = list.scrollTop;
    list.replaceChildren();
    for (const item of rows.slice(0, limit)) {
      const current = item.selected;
      const row = button(choices ? 'choice' : 'branch', 'git-row', item.name, current ? 'check' : choices ? 'folder' : item.busy ? 'lock' : 'branch');
      row.toggleAttribute('data-current', current);
      row.toggleAttribute('data-occupied', item.busy);
      row.disabled = !choices && (current || item.busy || item.unsafe || !!data.blocked);
      const name = html('span', '', item.name);
      if (item.path) {
        name.append(html('small', '', item.path));
        row.title += '\n' + item.path;
      }
      row.append(name);
      const badge = current ? '当前' : item.busy ? '已占用' : item.unsafe ? '只读' : '';
      if (badge) row.append(html('i', '', badge));
      row.setAttribute('aria-label', [item.name, badge, item.path].filter(Boolean).join(' '));
      row.onclick = event => {
        if (!event.isTrusted || row.disabled || waiting()) return;
        if (choices) {
          choosing = false;
          resetList();
          request('choose', item.id);
        } else request('prepare', item.id);
      };
      list.append(row);
    }
    if (!rows.length) list.append(html('div', 'git-status', choices ? '暂无可选仓库' : '暂无本地分支'));
    if (rows.length > limit) {
      const more = button('more', 'git-row', '加载更多');
      more.textContent = '加载更多';
      more.onclick = () => {
        const start = limit;
        const focused = list.contains(shadow.activeElement);
        limit += pageSize;
        renderList();
        locatePanel();
        if (focused) {
          const next = list.querySelector<HTMLButtonElement>(`button:nth-child(n+${start + 1}):enabled`);
          (next ?? panel).focus({ preventScroll: !next });
        }
      };
      list.append(more);
    }
    list.scrollTop = pos;
  }
  function render() {
    const pending = waiting();
    const review = pending ? undefined : data.review;
    const pick = choosing || !data.selected;
    const signature = JSON.stringify([data, pick, pending]);
    if (last === signature) return;
    last = signature;
    title.textContent = review ? '确认切换分支' : pick ? '选择仓库' : '本地分支';
    const repo = data.choices.find(r => r.id === data.selected);
    repoKey.hidden = !!review || pick || !repo;
    repoKey.disabled = pending || data.choices.length < 2;
    repoKey.lastElementChild!.toggleAttribute('hidden', data.choices.length < 2);
    repoText.textContent = (data.linked ? '工作树 · ' : '') + (repo?.path ?? '');
    repoKey.title = repo?.path ?? '';
    repoKey.setAttribute('aria-label', (data.choices.length > 1 ? '选择仓库 ' : '') + repoText.textContent);
    actions.hidden = note.hidden = summary.hidden = !review;
    list.hidden = !!review || pending;
    if (review) {
      status.hidden = true;
      summary.replaceChildren();
      for (const [label, value] of [['仓库', review.root], ['当前', review.from], ['切换到', review.to]] as const) {
        const row = html('div');
        row.append(html('small', '', label), html('b', '', value));
        summary.append(row);
      }
      cancel.focus({ preventScroll: true });
    } else if (pending) statusLine('正在核对仓库状态…');
    else {
      const reason = pick ? '' : data.blocked;
      const message = data.notice ?? reason ?? '';
      statusLine(message, message.startsWith('已切换到 ') ? 'ok' : 'blocked');
      renderList();
    }
    // Keep keyboard events in the menu even while loading or when every row is disabled.
    const focus = shadow.activeElement;
    if (!panel.contains(focus) || focus?.closest('[hidden],:disabled')) panel.focus({ preventScroll: true });
    locatePanel();
  }
  function locatePanel() {
    if (panel.hidden) return;
    const box = host.getBoundingClientRect();
    const margin = Math.max(8, parseFloat(metrics.style.getPropertyValue('--powertools-top-margin')) || 0);
    const space = box.top - margin - 7;
    const below = innerHeight - box.bottom - 15;
    const above = space >= 175 || space >= below;
    panel.style.maxHeight = Math.max(1, above ? space : below) + 'px';
    panel.style.left = Math.round(Math.max(8, Math.min(box.left, innerWidth - panel.offsetWidth - 8))) + 'px';
    panel.style.top = Math.round(above ? box.top - 7 - panel.offsetHeight : box.bottom + 7) + 'px';
  }
  function locate() {
    if (!host.isConnected) return;
    host.dataset.theme = metrics.dataset.theme ?? 'light';
    const rect = owner.getBoundingClientRect();
    const left = Math.max(4, rect.left + 4);
    const right = Math.min(innerWidth - 4, rect.right - 4);
    const width = Math.floor(right - left);
    host.style.maxWidth = Math.max(1, width) + 'px';
    host.toggleAttribute('data-mini', width < 204);
    host.toggleAttribute('data-tiny', width < 106);
    const top = rect.top - host.offsetHeight - 5;
    host.style.left = Math.round(left) + 'px';
    host.style.top = Math.round(top) + 'px';
    const actual = host.getBoundingClientRect();
    if (Math.abs(actual.left - left) > 1 || Math.abs(actual.top - top) > 1) {
      host.style.left = Math.round(2 * left - actual.left) + 'px';
      host.style.top = Math.round(2 * top - actual.top) + 'px';
    }
    const placed = host.getBoundingClientRect();
    let hidden = width < (trigger.hidden ? 36 : 80) || top < 0 || rect.top >= innerHeight || placed.right > right + 1 ||
      Math.abs(placed.left - left) > 2 || Math.abs(placed.top - top) > 2;
    if (!hidden) {
      // 命中检测需要包含目录栏本身，才能识别位于后方的对话控件。
      host.style.visibility = 'visible';
      hidden = overlap(host, owner);
    }
    host.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) hide();
    else locatePanel();
  }
  function update(view: GitView) {
    if (data && (view.scope !== data.scope || view.directory !== data.directory)) hide();
    data = view;
    folderText.textContent = view.folder;
    folder.title = '打开工作目录\n' + view.directory;
    if (view.notice && panel.hidden) folder.title += '\n' + view.notice;
    folder.setAttribute('aria-label', folder.title);
    trigger.hidden = divider.hidden = !view.choices.length;
    branchText.textContent = view.head ?? '选择仓库';
    trigger.title = view.head ? '查看本地分支\n' + view.head : '选择仓库';
    trigger.setAttribute('aria-label', trigger.title);
    if (trigger.hidden) hide();
    if (!panel.hidden) render();
  }

  folder.onclick = event => {
    if (!event.isTrusted) return;
    hide();
    request('open');
  };
  trigger.onclick = show;
  close.onclick = () => hide(true);
  repoKey.onclick = () => { choosing = true; resetList(); render(); };
  cancel.onclick = () => request('list');
  confirm.onclick = event => {
    if (!event.isTrusted || !data.review || waiting() || panel.hidden) return;
    request('confirm', data.review.id);
  };
  shadow.addEventListener('mousedown', e => {
    if ((e.target as Element)?.closest('button')) e.preventDefault();
    e.stopPropagation();
  });
  for (const name of ['click', 'pointerdown', 'dblclick', 'keyup', 'keypress']) {
    shadow.addEventListener(name, e => e.stopPropagation());
  }
  shadow.addEventListener('keydown', raw => {
    const e = raw as KeyboardEvent;
    e.stopPropagation();
    if (e.isComposing || panel.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); hide(true); return; }
    if (list.hidden || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = buttons.indexOf(shadow.activeElement as HTMLButtonElement);
    e.preventDefault();
    const index = e.key === 'ArrowDown' ? i + 1 : i === -1 ? buttons.length - 1 : i - 1;
    buttons[index]?.focus();
  });
  document.addEventListener('pointerdown', e => {
    if (!panel.hidden && !e.composedPath().includes(host)) hide();
  }, { signal, capture: true });
  document.addEventListener('focusin', e => {
    if (!panel.hidden && !e.composedPath().includes(host)) hide();
  }, { signal, capture: true });
  document.addEventListener('keydown', e => {
    if (!panel.hidden && e.key === 'Escape' && !e.isComposing && !e.composedPath().includes(host)) hide();
  }, { signal, capture: true });

  return {
    update, locate, hide,
    connected: () => host.parentElement === owner,
    active: (menu: boolean) => host.isConnected && host.style.visibility === 'visible' && (!menu || !panel.hidden),
    dispose() {
      abort.abort();
      if (popover && panel.matches(':popover-open')) panel.hidePopover();
      host.remove();
    },
  };
}
