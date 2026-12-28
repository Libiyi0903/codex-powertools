// Restrict the attended Linux test to the two startup routes observed in an
// isolated profile. A trusted URL alone never establishes a blank composer.
export function homeURL(url: unknown): url is string {
  return typeof url === 'string' && (url === 'app://-/index.html?restoreLastRoute=1' ||
    /^app:\/\/-\/(?:index\.html)?(?:\?initialRoute=(?:%2F|\/)(?:new)?)?$/.test(url));
}

type Target = { type: string; url: string; targetId: string };
type TopFrame = { id: string; loaderId: string; url: string; parentId?: string; urlFragment?: string };

export function singleHome(targets: Target[]) {
  const pages = targets.filter(t => t.type === 'page');
  const page = pages[0];
  if (pages.length !== 1 || !page || !homeURL(page.url) || typeof page.targetId !== 'string' || !page.targetId)
    throw new Error('No unique startup page');
  return { id: page.targetId, url: page.url };
}

export function homeFrame(page: ReturnType<typeof singleHome>, frame: TopFrame) {
  if (!homeURL(page.url) || frame.url !== page.url || frame.parentId || frame.urlFragment ||
      typeof frame.id !== 'string' || !frame.id || typeof frame.loaderId !== 'string' || !frame.loaderId)
    throw new Error('Unverified top frame');
  return { frame: frame.id, loader: frame.loaderId };
}

// Serialized in the page's isolated world. Never export a URL, editor
// contents, identifier or label. Only the fixed failure category leaves it.
export function blankHome(covered: boolean) {
  const d = document;
  if (top !== self || d.readyState !== 'complete' || d.visibilityState !== 'visible') return 'hidden';
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth &&
      r.bottom > 0 && r.top < innerHeight && getComputedStyle(el).visibility === 'visible';
  };
  const seen = (selector: string) => [...d.querySelectorAll(selector)].some(visible);
  const login = /^(?:log in|sign in|sign up|continue to sign in|continue signing in with your browser|sign in another way|log in or sign up|sign in to chatgpt|sign in with .+|continue with .+|登录|登入|注册|使用.+登录|登录或注册)$/i;
  const controls = [...d.querySelectorAll<HTMLElement>('button,a,[role=button]')].filter(visible);
  if (d.querySelector('[data-desktop-login-surface],[data-login-web-auth-control=true],input[type=email],input[type=password],input[name=username][autocomplete=email],a[href*="auth.openai.com"]') ||
      controls.some(el => login.test(el.innerText?.trim() ?? ''))) return 'login';
  if (d.querySelector('dialog[open],[role=dialog],iframe,body[data-desktop-starting],[data-dot-composer]') ||
      controls.some(el => /^(?:reload (?:app|window)|重新加载(?:应用|窗口))$/i.test(el.innerText?.trim() ?? '')) ||
      seen('[data-onboarding-layout],[data-onboarding-welcome-pane],[data-onboarding-composer],[data-startup-surface],.startup-loader,.startup-loader__status[role=status],[role=alert],[role=alertdialog]')) return 'overlay';
  if (d.querySelector('[data-app-action-sidebar-thread-active=true],[data-above-composer-conversation-id]:not([data-above-composer-conversation-id=""]),[data-content-search-turn-key],[data-turn-key],[data-message-author-role]')) return 'history';
  if (d.querySelector('[data-composer-attachment],[data-attachment-id],[data-composer-request-card]') ||
      [...d.querySelectorAll<HTMLInputElement>('input[type=file]')].some(el => !!el.files?.length)) return 'attachment';
  const toggle = '[data-app-shell-workspace-layout-toggle=right-panel]';
  const rightEditor = '[data-codex-composer-root],[data-codex-composer],[contenteditable=true],textarea,[role=textbox]';
  // A closed split may keep full-size children under a zero-width clip.
  const occupied = (node: Element) => {
    if (!visible(node)) return false;
    const r = node.getBoundingClientRect();
    let left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
    let top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    for (let el = node.parentElement; el; el = el.parentElement) {
      const style = getComputedStyle(el), rect = el.getBoundingClientRect();
      if (style.overflowX !== 'visible') { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
      if (style.overflowY !== 'visible') { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
    }
    return right > left && bottom > top;
  };
  const onlyToggle = (el: Element): boolean => el.matches('button' + toggle) ||
    (!el.matches('aside,main,article,[role=tabpanel]') && !!el.querySelector('button' + toggle) &&
     [...el.childNodes].every(n => n instanceof Element ? onlyToggle(n) : n.nodeType !== 3 || !n.textContent?.trim()));
  if (d.querySelector('[data-app-shell-workspace-layout=full],[data-app-shell-right-panel-full-width=true]') ||
      [...d.querySelectorAll(toggle + ':is([aria-expanded=true],[aria-pressed=true])')].some(occupied) ||
      [...d.querySelectorAll('[data-app-shell-focus-area=right-panel]')].some(el =>
        el.matches(rightEditor) || el.querySelector(rightEditor) ||
        !onlyToggle(el) && (occupied(el) || [...el.querySelectorAll('aside,section,main,[role=tabpanel],canvas,webview,[role=tab],[data-app-shell-pane-content-viewport]')].some(occupied)))) return 'right-pane';
  const roots = d.querySelectorAll('[data-codex-composer-root]');
  const root = roots[0];
  if (roots.length !== 1 || !root?.matches('[data-composer-placement=home]') ||
      !root.closest('[data-app-shell-main-pane],[data-app-shell-focus-area=main]') ||
      !d.querySelector('[data-app-shell-main-pane],[data-app-shell-main-surface]') ||
      root.closest('[data-app-shell-focus-area=right-panel],[hidden],[aria-hidden=true],[inert]:not([data-codex-powertools-inert])') ||
      !root.querySelector('[data-composer-footer-responsive]') || !root.querySelector('[data-above-composer-portal]')) return 'composer';
  const editors = root.querySelectorAll('[data-codex-composer][contenteditable=true]');
  const editor = editors[0];
  if (editors.length !== 1 || !editor || !visible(editor) || editor.querySelector(':not(p,br)') ||
      editor.textContent?.length || [...d.querySelectorAll('textarea,[contenteditable=true],[role=textbox],input:not([type=hidden]):not([type=file])')]
        .some(el => el !== editor && visible(el))) return 'draft';
  const r = editor.getBoundingClientRect();
  if (!covered && !editor.contains(d.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return 'covered';
  return 'blank';
}
