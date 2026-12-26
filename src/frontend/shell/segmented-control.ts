import { createDom } from './dom.ts';

// Serialized with the dashboard. Only a committed selection changes ARIA and the view.
export function segmentedControl<K extends string>(label: string, labels: Record<K, string>,
    select: (key: K) => void, role: 'group' | 'tablist' = 'group') {
  const { box, el } = createDom();
  const tabs = role === 'tablist';
  const node = box(tabs ? 'pill tabs' : 'pill');
  node.setAttribute('role', role);
  node.setAttribute('aria-label', label);
  const keys = Object.keys(labels) as K[];
  const buttons = keys.map(key => {
    const button = el('button', '', labels[key]);
    button.type = 'button';
    if (tabs) button.setAttribute('role', 'tab');
    button.onclick = event => { if (event.isTrusted) select(key); };
    node.append(button);
    return button;
  });
  let active = -1;
  let stretch: Animation | undefined;
  type Drag = { id: number; x: number; step: number; nearest: number };
  let drag: Drag | undefined;

  function set(key: K) {
    const next = keys.indexOf(key);
    if (buttons[next]?.hidden) return;
    if (next === active) {
      node.style.setProperty('--selection-index', String(buttons.filter(b=>!b.hidden).indexOf(buttons[next]!)));
      return;
    }
    // A drag already stretches the glass. Let CSS settle it from its current shape.
    if (active >= 0 && !drag && node.getClientRects().length && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      stretch?.cancel();
      stretch = node.animate([
        { transform:'scale(1)', easing:'ease-out' },
        { transform:'scale(1.12,.95)', offset:.24, easing:'ease-in-out' },
        { transform:'scale(.965,1.035)', offset:.56, easing:'ease-in-out' },
        { transform:'scale(1.01,.99)', offset:.78, easing:'ease-in-out' },
        { transform:'scale(1)' },
      ], { duration:400, pseudoElement:'::before' });
    }
    cancel();
    active = next;
    node.style.setProperty('--selection-index', String(buttons.filter(b=>!b.hidden).indexOf(buttons[active]!)));
    buttons.forEach((button, i) => {
      button.setAttribute(tabs ? 'aria-selected' : 'aria-pressed', String(i === active));
      if (tabs) button.tabIndex = i === active ? 0 : -1;
    });
  }

  function cancel() {
    if (!drag) return;
    const { id, nearest } = drag;
    drag = undefined;
    if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
    buttons[nearest]!.removeAttribute('data-preview');
    node.removeAttribute('data-dragging');
    node.style.removeProperty('--drag-index');
    node.style.removeProperty('--stretch');
  }
  node.onpointerdown = event => {
    if (!event.isTrusted || event.button !== 0 || !event.isPrimary || event.pointerType !== 'mouse' ||
        drag || event.target !== buttons[active]) return;
    const center = (button: HTMLElement) => {
      const rect = button.getBoundingClientRect();
      return rect.left + rect.width / 2;
    };
    const step = center(buttons[1]!) - center(buttons[0]!);
    if (!step) return;
    // Capture on the track so the click following a drag cannot reselect the old button.
    node.setPointerCapture(event.pointerId);
    stretch?.cancel();
    drag = { id:event.pointerId, x:event.clientX, step, nearest:active };
    node.dataset.dragging = '';
    buttons[active]!.dataset.preview = '';
  };
  function position({ x, step }: Drag, clientX: number) {
    const index = buttons.filter(b => !b.hidden).indexOf(buttons[active]!) + (clientX - x) / step;
    return Math.min(buttons.filter(b => !b.hidden).length - 1, Math.max(0, index));
  }
  node.onpointermove = event => {
    if (!event.isTrusted || drag?.id !== event.pointerId) return;
    if (!(event.buttons & 1)) return cancel();
    const index = position(drag, event.clientX);
    const nearest = buttons.indexOf(buttons.filter(b => !b.hidden)[Math.round(index)]!);
    if (nearest !== drag.nearest) {
      buttons[drag.nearest]!.removeAttribute('data-preview');
      buttons[nearest]!.dataset.preview = '';
      drag.nearest = nearest;
    }
    node.style.setProperty('--drag-index', String(index));
    node.style.setProperty('--stretch', String(1.04 + .16 * Math.abs(index - nearest)));
  };
  node.onpointerup = event => {
    if (!event.isTrusted || drag?.id !== event.pointerId) return;
    const next = buttons.indexOf(buttons.filter(b => !b.hidden)[Math.round(position(drag, event.clientX))]!);
    if (next === active || !node.getClientRects().length) return cancel();
    select(keys[next]!);
    cancel();
    buttons[next]!.focus({ preventScroll:true });
  };
  node.onlostpointercapture = node.onpointercancel = event => {
    if (event.pointerId === drag?.id) cancel();
  };
  node.addEventListener('focusout', cancel);
  node.addEventListener('cancel', cancel);
  return { node, keys, buttons, set };
}
