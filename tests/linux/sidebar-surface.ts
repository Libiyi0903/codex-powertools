import { mountNavigation } from '../../src/frontend/shell/sidebar-navigation.ts';
import { blankHome, homeURL } from '../../scripts/launchers/linux-home.ts';

// Executed only on the confirmed blank startup page, in a private world.
// The navigation comes from the product. The content is a local test panel.
async function install() {
  const g = globalThis as typeof globalThis & {
    __ptRobotSidebar?: { status(): string; dispose(): boolean };
  };
  const url = location.href;
  const button = 'button[data-codex-powertools-nav]';
  const panel = '[data-codex-powertools-page]';
  const existing = button + ',' + panel + ',[data-codex-powertools-inert],[data-codex-powertools],[data-p1-robot]';
  if (!homeURL(url)) return 'route';
  if (g.__ptRobotSidebar || document.querySelector(existing)) return 'existing';
  const initial = blankHome(false);
  if (initial !== 'blank') return initial;
  const editorSelector = '[data-codex-composer-root] [data-codex-composer][contenteditable=true]';
  const editor = document.querySelector(editorSelector);
  const pending = new AbortController();
  let touched = false;
  try {
    for (const event of ['pointerdown', 'keydown', 'input', 'paste', 'drop', 'compositionstart']) {
      addEventListener(event, () => { touched = true; }, { capture: true, signal: pending.signal });
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  } finally {
    pending.abort();
  }
  if (touched || !editor?.isConnected || editor !== document.querySelector(editorSelector) ||
      location.href !== url || g.__ptRobotSidebar || document.querySelector(existing)) return 'changed';
  const again = blankHome(false);
  if (again !== 'blank') return again;
  let acknowledged = false, dismissed = false, disposed = false, timer = 0, lease = 0;
  let settled = false, paint = 0;
  const abort = new AbortController();
  const content = document.createElement('section');
  const title = document.createElement('h1');
  const back = document.createElement('button');
  const nav = mountNavigation(open => {
    cancelAnimationFrame(paint);
    settled = false;
    back.disabled = true;
    if (!open) {
      // Escape and a second click on the sidebar are ordinary dismissal.
      // Neither is evidence that the user could read the content.
      if (!acknowledged) dismissed = true;
      return;
    }
    acknowledged = false;
    const dark = nav.root.classList.contains('dark');
    content.style.colorScheme = dark ? 'dark' : 'light';
    content.style.backgroundColor = dark ? '#171b23' : '#f6f8fc';
    content.style.color = dark ? '#f4f7fc' : '#172035';
    paint = requestAnimationFrame(() => {
      paint = requestAnimationFrame(() => { settled = true; });
    });
  }, () => {
    if (!disposed && !timer) timer = requestAnimationFrame(() => {
      timer = 0;
      if (!valid()) dispose();
      else nav.reconcile();
    });
  });
  const valid = () => !disposed && editor.isConnected && editor === document.querySelector(editorSelector) && location.href === url &&
    document.querySelectorAll(button).length <= 1 && document.querySelectorAll(panel).length <= 1 &&
    blankHome(nav.isOpen()) === 'blank';
  function dispose() {
    if (!disposed) {
      disposed = true;
      abort.abort();
      clearTimeout(lease);
      cancelAnimationFrame(timer);
      cancelAnimationFrame(paint);
      nav.dispose();
      delete g.__ptRobotSidebar;
    }
    return !document.querySelector(existing) && !!editor?.isConnected && !editor.closest('[inert]') &&
      location.href === url && editor === document.querySelector(editorSelector) && blankHome(false) === 'blank';
  }
  function hit(el: Element) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 &&
      r.bottom <= innerHeight + 1 && r.right <= innerWidth + 1 &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }
  // A hit on the outer host alone says nothing about the closed shadow tree.
  function legible(el: HTMLElement, host: Element, background: Element) {
    const r = el.getBoundingClientRect(), box = host.getBoundingClientRect();
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        r.width < 80 || r.height < 18 || r.left < box.left || r.top < box.top ||
        r.right > box.right || r.bottom > box.bottom || el.scrollWidth > el.clientWidth + 1 ||
        el.scrollHeight > el.clientHeight + 1) return false;
    const shadow = nav.root.getRootNode();
    if (!(shadow instanceof ShadowRoot) || shadow.host !== host) return false;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (document.elementFromPoint(x, y) !== host || !el.contains(shadow.elementFromPoint(x, y))) return false;
    const luminance = (color: string) => {
      const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
      if (!rgb) return NaN;
      const linear = (value: number) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      return .2126 * linear(+rgb[1]! / 255) + .7152 * linear(+rgb[2]! / 255) + .0722 * linear(+rgb[3]! / 255);
    };
    const style = getComputedStyle(el);
    const ink = luminance(style.webkitTextFillColor || style.color);
    const paper = luminance(getComputedStyle(background).backgroundColor);
    return (Math.max(ink, paper) + .05) / (Math.min(ink, paper) + .05) >= 4.5;
  }
  function panelStatus(host: Element) {
    const box = host.getBoundingClientRect();
    if (box.width < 240 || box.height < 210) return 'panel-size';
    if (!legible(title, host, content)) return 'panel-text';
    if (!legible(back, host, back)) return 'panel-action';
    return 'opened';
  }
  function status() {
    if (!valid()) return 'changed';
    const buttons = document.querySelectorAll(button), hosts = document.querySelectorAll(panel);
    const item = buttons[0], host = hosts[0];
    if (!item || !nav.available() || !nav.settingsAvailable()) return 'missing';
    if (!host || buttons.length !== 1 || hosts.length !== 1) return 'duplicate';
    if (!hit(item)) return 'obscured';
    if (nav.isOpen()) {
      if (!settled) return 'opening';
      if (item.getAttribute('aria-expanded') !== 'true' || !hit(host)) return 'obscured';
      const result = panelStatus(host);
      back.disabled = result !== 'opened';
      return result;
    }
    if (item.getAttribute('aria-expanded') !== 'false' || !host.hasAttribute('hidden') ||
        document.querySelector('[data-codex-powertools-inert]')) return 'changed';
    return acknowledged ? 'confirmed' : dismissed ? 'retry' : 'ready';
  }
  try {
    lease = window.setTimeout(dispose, 75000);
    for (const event of ['pagehide', 'beforeinput', 'paste', 'drop', 'compositionstart']) {
      addEventListener(event, dispose, { capture: true, signal: abort.signal });
    }
    content.style.cssText = 'font:15px/1.5 system-ui,sans-serif;display:grid;align-content:safe center;' +
      'justify-items:center;text-align:center;height:100%;box-sizing:border-box;padding:16px;gap:10px;overflow:auto;' +
      '-webkit-text-fill-color:currentColor;letter-spacing:normal;text-shadow:none;white-space:normal';
    const label = document.createElement('div');
    label.textContent = 'Powertools  /  Linux';
    label.style.cssText = 'font-size:13px;font-weight:600;letter-spacing:1px;opacity:.8';
    title.style.cssText = 'font-size:24px;line-height:1.4;margin:0;font-weight:650;color:inherit;-webkit-text-fill-color:currentColor';
    title.textContent = '侧栏入口已打开';
    const note = document.createElement('div');
    note.textContent = '确认后将返回空白输入框。';
    back.disabled = true;
    back.type = 'button';
    back.textContent = '我已看到，返回 Codex';
    back.style.cssText = 'margin-top:8px;background:#144fc4;color:#fff;-webkit-text-fill-color:currentColor;' +
      'cursor:pointer;font:inherit;font-weight:600;padding:10px 18px;border-radius:12px;border:0;' +
      'pointer-events:auto;-webkit-app-region:no-drag';
    back.addEventListener('click', event => {
      if (!event.isTrusted || back.disabled || !nav.isOpen() || status() !== 'opened') return;
      acknowledged = true;
      nav.close();
    }, { signal: abort.signal });
    content.append(label, title, note, back);
    nav.root.append(content);
    g.__ptRobotSidebar = { status, dispose };
    nav.reconcile();
    const result = status();
    if (result !== 'ready') dispose();
    return result;
  } catch {
    dispose();
    return 'unavailable';
  }
}

export function sidebarScript() {
  return `(() => {\n${homeURL}\n${blankHome}\n${mountNavigation}\nreturn (${install})();\n})()`;
}
