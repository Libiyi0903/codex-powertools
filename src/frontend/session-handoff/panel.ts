import type { Privacy, Purpose } from '../../backend/session-handoff/content.ts';
import type { HandoffSession, Output } from '../../backend/session-handoff/session.ts';

export type HandoffActions = { copy?: Output; save?: Output; close?: () => void };

// The coordinator mounts this inside its own action area. All dependencies are explicit,
// so this function can be injected with toString() in the isolated world.
export function mountSessionHandoff(root: HTMLElement, session: HandoffSession, actions: HandoffActions = {}) {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const wrapper = el('div');
  const shadow = wrapper.attachShadow({ mode: 'closed' });
  const style = el('style', `
    :host{display:block;color:inherit;font:inherit;min-width:0;color-scheme:inherit}
    *{box-sizing:border-box;min-width:0}
    section{display:grid;gap:10px;overflow-wrap:anywhere;font-size:13px;line-height:1.55;padding:12px;
      --line:color-mix(in srgb,currentColor 21%,transparent);--soft:color-mix(in srgb,currentColor 6%,transparent)}
    div,nav,header,label{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
    header{justify-content:space-between}h2,h3,p{font:inherit;margin:0}h2,h3{font-weight:600}
    p,small{opacity:.82}small{font-size:12px}summary,label,button,select,input{cursor:pointer}
    button,select,textarea{font:inherit;color:inherit;border:1px solid var(--line);border-radius:7px;
      background:transparent;padding:5px 9px;max-width:100%}
    button:hover:enabled,button[aria-pressed=true]{background:var(--soft);border-color:currentColor}
    button:disabled{opacity:.48;cursor:default}button.primary{background:#16664f;color:white;border-color:transparent}
    button.primary:hover:enabled{background:#125440}button:focus-visible,summary:focus-visible,select:focus-visible,
    textarea:focus-visible{outline:2px solid #468fea;outline-offset:2px}
    textarea{width:100%;display:block;resize:vertical;line-height:1.5;min-height:3.5em}
    textarea.preview{font:12px/1.65 ui-monospace,monospace;min-height:12em}
    details>div,details>textarea,details>button{margin-top:6px}
    .turns{max-height:10em;overflow:auto;align-items:start}
    .turns label{background:var(--soft);padding:3px 7px;border-radius:5px}
    [role=status]{font-weight:500}dialog{color:CanvasText;background:Canvas;max-width:min(560px,94vw);
      width:100%;max-height:90vh;border-radius:12px;border:1px solid var(--line);padding:16px}
    dialog>div,dialog>textarea,dialog>p{margin-top:10px}dialog::backdrop{background:rgb(0 0 0/.32)}
  `);
  const body = el('section');
  body.setAttribute('aria-label', '对话导出与任务交接');
  shadow.append(style, body);
  root.append(wrapper);

  const copy: Output = actions.copy ?? (async (text, signal) => {
    if (signal.aborted) return 'cancelled';
    await navigator.clipboard.writeText(text);
    return 'done';
  });
  type Picker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  const picker = (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker;
  const save: Output | undefined = actions.save ?? (picker && (async (text, signal) => {
    try {
      const handle = await picker.call(window, { suggestedName: 'conversation.md' });
      if (signal.aborted) return 'cancelled';
      const stream = await handle.createWritable();
      try {
        if (!signal.aborted) await stream.write(text);
        if (signal.aborted) { await stream.abort(); return 'cancelled'; }
        await stream.close();
        return 'done';
      } catch (error) { await stream.abort().catch(() => {}); throw error; }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled';
      throw error;
    }
  }));

  const row = (...items: HTMLElement[]) => { const node = el('div'); node.append(...items); return node; };
  function button(label: string, action: () => void, disabled = false, primary = false) {
    const node = el('button', label);
    node.type = 'button';
    node.disabled = disabled;
    if (primary) node.className = 'primary';
    node.onclick = e => { if (e.isTrusted && e.detail < 2 && !node.disabled && node.isConnected) action(); };
    return node;
  }
  function area(label: string, value = '', rows = 3) {
    const node = el('textarea');
    node.setAttribute('aria-label', label);
    node.autocomplete = 'off';
    node.spellcheck = false;
    node.rows = rows;
    node.value = value;
    return node;
  }
  function check(label: string, value: boolean, action: (checked: boolean) => void, disabled = false) {
    const node = el('label'), box = el('input');
    box.type = 'checkbox';
    box.checked = value;
    box.disabled = disabled;
    box.onchange = e => { if (e.isTrusted && box.isConnected) action(box.checked); };
    node.append(box, label);
    return node;
  }
  function privacy(policy: Privacy, busy: boolean) {
    const controls = row();
    const bases = { project: '同项目接续', markdown: 'Markdown 导出', external: '外部分享' };
    function choices(label: string, list: Record<string, string>, value: string, change: (s: string) => void) {
      const field = el('label', label), select = el('select');
      for (const [key, name] of Object.entries(list)) select.add(new Option(name, key));
      select.value = value;
      select.disabled = busy;
      select.onchange = e => { if (e.isTrusted) change(select.value); };
      field.append(select);
      controls.append(field);
    }
    choices('用途', { ...bases, custom: '自定义' }, policy.purpose, choice =>
      session.purpose(choice === 'custom' ? { purpose: 'custom', base: policy.purpose === 'custom' ? policy.base : policy.purpose }
        : { purpose: choice as Purpose }));
    if (policy.purpose === 'custom') {
      choices('基于', bases, policy.base, base => session.purpose({ purpose: 'custom', base: base as Purpose }));
      for (const [field, name, fallback] of [
        ['hideIdentity', '身份', true], ['hidePaths', '绝对路径', policy.base !== 'project'],
        ['hideLinks', '链接和机器名', policy.base === 'external'], ['hideProject', '项目线索', policy.base === 'external'],
      ] as const) controls.append(check('隐藏' + name, policy[field] ?? fallback, value =>
        session.purpose({ ...policy, [field]: value }), busy));
    }
    return controls;
  }

  let disposed = false;
  let dialog: HTMLDialogElement | undefined;
  let unsubscribe: (() => void) | undefined;
  const leave = () => dispose();
  window.addEventListener('pagehide', leave, { once: true });
  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe?.();
    window.removeEventListener('pagehide', leave);
    dialog?.close();
    dialog = undefined;
    body.replaceChildren();
    wrapper.remove();
    session.invalidate();
  }
  function render() {
    const s = session.state();
    if (disposed || s.closed) return dispose();
    dialog?.close();
    dialog = undefined;
    const focus = shadow.activeElement;
    const focusLabel = focus?.tagName === 'BUTTON' ? focus.textContent : undefined;
    body.replaceChildren();
    const handoff = s.mode === 'handoff';
    const nav = el('nav');
    for (const [mode, name] of [['handoff', '任务交接'], ['exportChat', '导出 Markdown']] as const) {
      if (!s.flags[mode]) continue;
      const tab = button(name, () => session.switchTo(mode), s.busy);
      tab.setAttribute('aria-pressed', String(mode === s.mode));
      nav.append(tab);
    }
    const header = el('header');
    header.append(nav, button('关闭并放弃', () => { dispose(); actions.close?.(); }));
    body.append(header, privacy(s.policy, s.busy));
    if (handoff) {
      body.append(el('p', '生成会在原会话增加一轮，可能消耗额度并留在原生历史中。AI 可参考其他轮次，早期上下文可能已压缩。'));
      const generate = row();
      if (s.canGenerate) generate.append(button('生成交接稿', () => session.generate(), s.busy, true));
      if (s.waiting) generate.append(button('结束后生成', () => session.generate(true), s.busy));
      if (s.unreadable) generate.append(button('重读同一轮', () => session.reread(), s.busy));
      generate.append(button('查看生成指令', () => session.showInstruction(), s.busy));
      body.append(generate);
      if (!s.canGenerate && !s.sourceLocked)
        body.append(el('p', '无法核对原会话回执。可复制生成指令，手动在原会话发出，再导入回复。'));
      const options = el('details');
      const extra = area('补充要求', s.extra);
      options.append(el('summary', s.extra ? '修改本次补充要求' : '自定义交接要求'), extra,
        button('应用并复核要求', () => session.requirements(extra.value), s.busy));
      body.append(options);
      if (s.extra) body.append(el('p', '已应用要求　' + s.extra));
      if (s.prompt) {
        const prompt = area('生成指令', s.prompt, 8);
        prompt.readOnly = true;
        body.append(prompt, row(button('已复核，复制生成指令', () => session.output(s.revision, 'instruction', copy), s.busy)));
      }
      const imported = area('粘贴原会话的交接稿');
      imported.placeholder = '粘贴原会话的最终回复';
      const manual = el('details');
      manual.open = !s.canGenerate && !s.text;
      manual.append(el('summary', '手动导入交接稿'), imported,
        button(s.text ? '替换预览并复查' : '导入并复查', () => session.importDraft(imported.value), s.busy));
      body.append(manual);
    } else {
      body.append(el('p', '导出不调用 AI。只包含用户消息、最终回复和附件名称。'));
      if (s.canList) body.append(row(button('读取可见轮次', () => session.list(), s.busy)));
      else body.append(el('p', '当前无法核实历史范围。可逐轮手动导入，或使用原生复制并自行复核隐私。'));
      const manual = el('details');
      const user = area('用户消息'), assistant = area('最终回复');
      user.placeholder = '用户消息';
      assistant.placeholder = '最终回复';
      manual.open = !s.canList;
      manual.append(el('summary', '逐轮手动导入'), user, assistant,
        button(s.manual ? '添加一轮' : '切换为手动并添加一轮', () => session.addTurn(user.value, assistant.value), s.busy));
      body.append(manual);
      if (s.count) {
        const positions = Array.from({ length: s.count }, (_, i) => i + 1);
        const selection = new Set(s.selected);
        body.append(row(el('strong', '已选 ' + s.selected.length + ' / ' + s.count + ' 轮'),
          button('全选', () => session.select(positions), s.busy), button('清空选择', () => session.select([]), s.busy)));
        const turns = row();
        turns.className = 'turns';
        for (const n of positions) turns.append(check('第 ' + n + ' 轮', selection.has(n), checked => {
          if (checked) selection.add(n); else selection.delete(n);
          session.select([...selection]);
        }, s.busy));
        body.append(turns, row(button('预览 Markdown', () => session.exportMarkdown(), !s.selected.length || s.busy, true)));
      }
    }
    if (s.busy || s.waiting) body.append(row(button('取消本次操作', session.cancel)));
    const message = el('p', s.status);
    message.setAttribute('role', 'status');
    body.append(message);
    if (s.text) {
      const editor = area(handoff ? '交接稿' : 'Markdown 预览', s.text, 11);
      editor.className = 'preview';
      editor.readOnly = s.busy;
      const update = button('复查编辑', () => session.edit(editor.value), true);
      const reviewed = check('我已逐项复核', s.reviewed, value => session.review(s.revision, value), s.busy);
      const disabled = !s.reviewed || s.busy;
      const outputs = row(button(handoff ? '复制交接内容' : '复制 Markdown',
        () => session.output(s.revision, 'copy', copy), disabled));
      if (!handoff && save) outputs.append(button('另存为…', () => session.output(s.revision, 'save', save), disabled));
      if (handoff && s.canPrefill) outputs.append(button(s.created ? '重试填入原草稿' : '创建新对话（仅预填）',
        () => session.prefillOnly(s.revision), disabled));
      if (handoff && s.canExecute) outputs.append(button(s.filled ? '开始执行…' : '创建并开始执行…',
        () => session.ask(s.revision), disabled));
      editor.oninput = () => {
        session.stageEdit(editor.value);
        update.disabled = false;
        const box = reviewed.querySelector('input')!;
        box.checked = false;
        box.disabled = true;
        for (const node of outputs.querySelectorAll('button')) node.disabled = true;
        message.textContent = '内容已修改，请先复查编辑。';
      };
      body.append(el('h3', handoff ? '交接稿 · 可编辑' : 'Markdown 预览 · 可编辑'), editor,
        el('small', '始终过滤可识别凭据。自动检查可能漏检，请人工复核。' +
          (s.removed.length ? ' 本次已隐藏 ' + s.removed.join('、') + '。' : '')),
        row(update, reviewed), outputs);
      if (handoff && !s.canPrefill && !s.canExecute && !s.targetLocked && !s.filled)
        body.append(el('p', '无法安全写入目标，请复制审核稿后在原生新对话中粘贴。'));
      if (!handoff && !save) body.append(el('p', '当前窗口缺少保存框，请复制后自行保存。'));
    }
    if (s.confirm) {
      const cancel = button('取消', session.cancel);
      const final = area('最终发送内容', s.confirm.text, 12);
      final.readOnly = true;
      dialog = el('dialog');
      dialog.setAttribute('aria-label', '确认开始执行');
      dialog.oncancel = e => { e.preventDefault(); session.cancel(); };
      cancel.autofocus = true;
      dialog.append(el('h2', '确认开始执行'), el('p', '工作空间　' + s.confirm.workspace),
        el('p', '项目　' + s.confirm.project), el('p', '下列内容将发送到目标对话并启动一次任务。'),
        final, row(cancel, button('确认发送并开始执行', () => session.confirm(s.revision, s.confirm!.token), false, true)));
      body.append(dialog);
      dialog.showModal();
      cancel.focus();
    } else if (focusLabel) {
      Array.from(body.querySelectorAll('button')).find(node => node.textContent === focusLabel)?.focus({ preventScroll: true });
    }
  }
  unsubscribe = session.subscribe(render);
  render();
  return { dispose };
}
