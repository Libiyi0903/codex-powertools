// Runs in the isolated document, shared by the inline metrics and the upper Git bar.
export function overlapsNative(host: HTMLElement, owner: HTMLElement,
    bounds: (el: Element) => DOMRect = el => el.getBoundingClientRect()) {
  const rect = host.getBoundingClientRect();
  const controls = 'button,a,input,select,textarea,[tabindex]:not([tabindex="-1"]),[role=button],[role=menuitem],[contenteditable=true]';
  // Disabled, pointer-transparent buttons can still be visible. Check bounds
  // inside the composer and hit-test portal controls above it. Ignore any
  // page-level focus wrapper which is itself an ancestor of our host.
  for (const el of owner.querySelectorAll<HTMLElement>(controls)) {
    const b = bounds(el);
    if (b.width && b.height && b.top < rect.bottom && b.bottom > rect.top &&
        b.right > rect.left && b.left < rect.right && getComputedStyle(el).visibility !== 'hidden') return true;
  }
  // The native footer may have a transparent stacking context above the
  // chips. Only follow layers inside this composer, never a menu or portal.
  const layers = host.dataset.place === 'inline' ? new Set<Element>() : null;
  for (let x = rect.left + 3; x < rect.right; x += 9) {
    for (const y of [rect.top + 3, rect.top + rect.height / 2, rect.bottom - 3]) {
      let behind = false;
      for (const el of document.elementsFromPoint(x, y)) {
        // Hit testing also lists covered links/buttons in the transcript.
        // Still collect footer layers below the chips so their z-order is
        // stable on subsequent measurements.
        if (el === host) { behind = true; continue; }
        if (behind && !owner.contains(el)) continue;
        const control = el.closest(controls);
        if (control && !control.contains(host)) return true;
        if (layers && el !== host && el !== owner && !layers.has(el) && owner.contains(el)) {
          // A pointer-transparent ancestor is missing from elementsFromPoint
          // but still establishes the stacking context of its children.
          for (let p: Element | null = el; p && p !== owner && !layers.has(p); p = p.parentElement) {
            if (p.matches('[role=dialog],[role=menu],[role=listbox],[popover]')) return true;
            layers.add(p);
          }
        }
      }
    }
  }
  if (layers) {
    let z = 2;
    for (const el of layers) {
      const level = Number(getComputedStyle(el).zIndex);
      if (Number.isFinite(level)) z = Math.max(z, level + 1);
    }
    host.style.zIndex = String(z);
  }
  return false;
}

// The responsive footer can wrap the editor or cover just one group of
// buttons. Use the visible bottom row in this composer, independent of nesting.
export function positionMetrics(host: HTMLElement, owner: HTMLElement, editor: HTMLElement, overlap: typeof overlapsNative) {
  function hide() {
    host.style.visibility = 'hidden';
    return false;
  }
  const root = owner.getBoundingClientRect();
  // A multiline ProseMirror or attachment can extend far past the bottom of
  // its scrolling viewport. Use the same visible bounds for finding the row
  // and testing native controls. Cache only for this layout pass.
  const clips = new Map<Element, { top: number; bottom: number } | null>();
  const measured = new Map<Element, DOMRect>();
  function bounds(el: Element): DOMRect {
    const saved = measured.get(el);
    if (saved) return saved;
    const b = el.getBoundingClientRect();
    let top = b.top, bottom = b.bottom;
    for (let p = el.parentElement; p && p !== owner; p = p.parentElement) {
      let clip = clips.get(p);
      if (clip === undefined) {
        clip = null;
        if (getComputedStyle(p).overflowY !== 'visible' && p.getClientRects().length) {
          const start = p.getBoundingClientRect().top + p.clientTop;
          clip = { top: start, bottom: start + p.clientHeight };
        }
        clips.set(p, clip);
      }
      if (clip) {
        top = Math.max(top, clip.top);
        bottom = Math.min(bottom, clip.bottom);
      }
    }
    // With a tall attachment above it the whole editor can be below the
    // viewport. Collapse it at the clip edge, not at its offscreen origin.
    const visible = top === b.top && bottom === b.bottom ? b :
      new DOMRect(b.left, Math.min(top, bottom), b.width, Math.max(0, bottom - top));
    measured.set(el, visible);
    return visible;
  }
  const edit = bounds(editor);
  const buttons = 'button,[role=button],a,input,select,[role=menuitem]';
  const blocks: DOMRect[] = [];
  let center = 0;
  for (const el of owner.querySelectorAll(buttons + ',svg,img,label')) {
    if (editor.contains(el) || el.contains(editor)) continue;
    const box = bounds(el);
    if (!box.width || !box.height || box.bottom <= edit.bottom || box.top >= root.bottom ||
        box.left >= root.right || box.right <= root.left || getComputedStyle(el).visibility !== 'visible') continue;
    blocks.push(box);
    const mid = (box.top + box.bottom) / 2;
    if (el.matches(buttons) && mid <= root.bottom && mid > edit.bottom) center = Math.max(center, mid);
  }
  const height = host.getBoundingClientRect().height;
  // A request card can put the native buttons beside the editor instead
  // of below it. Never use the draft's typing area as an empty button gap.
  const card = !center && owner.querySelector('[data-composer-request-card]');
  if (card && edit.height > 0 && getComputedStyle(card).display !== 'none') {
    const sameRow = [...owner.querySelectorAll(buttons)].some(el => {
      if (editor.contains(el) || el.contains(editor) || card.contains(el)) return false;
      const box = bounds(el);
      const mid = (box.top + box.bottom) / 2;
      return box.width && box.height && mid > edit.top && mid < edit.bottom &&
        (box.right <= edit.left || box.left >= edit.right) && getComputedStyle(el).visibility === 'visible';
    });
    if (sameRow) {
      // Share the strip above the composer with Git. Leave its two buttons
      // their minimum 80px and an 8px gap, even in the narrow chat pane.
      const git = owner.querySelector(':scope > [data-codex-powertools-git]');
      const left = Math.max(4, root.left + 4) + (git ? 88 : 0);
      const right = Math.min(innerWidth - 4, root.right - 4);
      const top = root.top - height - 5;
      if (!height || top < 0 || root.top >= innerHeight || right <= left) return hide();
      host.dataset.place = 'above';
      host.style.zIndex = '2';
      host.setAttribute('data-dense', '');
      host.setAttribute('data-compact', '');
      host.style.setProperty('--powertools-chip-room', Math.floor(right - left) + 'px');
      const box = host.getBoundingClientRect();
      if (!box.width || right - box.width < left) return hide();
      return placeAt(right - box.width, top, box);
    }
  }
  if (host.dataset.place !== 'inline') host.dataset.place = 'inline';
  const top = center - height / 2;
  if (!center || !height || top < Math.max(0, edit.bottom - 1) || top + height > Math.min(innerHeight, root.bottom + 1)) return hide();

  // Keep clearance on the model side. The approval side uses the same
  // gap as the chips, which depends on how much of the row fits.
  let previous = -Infinity, left = 0, right = 0;
  for (const b of blocks.sort((a, b) => a.left - b.left)) {
    if (b.bottom <= top || b.top >= top + height) continue;
    const start = Math.max(previous, root.left, 0);
    const end = Math.min(b.left, root.right, innerWidth) - 5;
    if (previous !== -Infinity && end - start > right - left) {
      left = start;
      right = end;
    }
    previous = Math.max(previous, b.right);
  }
  if (right <= left) return hide();
  host.removeAttribute('data-compact');
  host.removeAttribute('data-dense');
  const startX = () => left + parseFloat(getComputedStyle(host).getPropertyValue('--powertools-chip-gap'));
  let x = startX();
  if (x + host.getBoundingClientRect().width > right) {
    host.setAttribute('data-dense', '');
    x = startX();
    if (x + host.getBoundingClientRect().width > right) {
      host.style.setProperty('--powertools-chip-room', Math.floor(right - x) + 'px');
      host.setAttribute('data-compact', '');
      // Keep the metrics when the optional chat action would hide the entire row.
      if (x + host.getBoundingClientRect().width > right) host.setAttribute('data-compact', 'metrics');
    }
  }
  const before = host.getBoundingClientRect();
  if (!Number.isFinite(x) || !before.width || x + before.width > right) return hide();
  return placeAt(x, top, before);

  function placeAt(x: number, top: number, before: DOMRect) {
    // Adjust from the measured origin so a translated ancestor is harmless.
    host.style.left = (parseFloat(host.style.left) || 0) + x - before.left + 'px';
    host.style.top = Math.round((parseFloat(host.style.top) || 0) + top - before.top) + 'px';
    const placed = host.getBoundingClientRect();
    if (Math.abs(placed.left - x) > 1 || Math.abs(placed.top - top) > 1) return hide();
    // Include the full row in the hit stack, even when initially hidden or
    // sampling the gaps between chips. Restore click-through before painting.
    host.style.visibility = 'visible';
    const pointerEvents = host.style.pointerEvents;
    host.style.pointerEvents = 'auto';
    try {
      if (overlap(host, owner, bounds)) return hide();
    } finally {
      host.style.pointerEvents = pointerEvents;
    }
    return true;
  }
}
