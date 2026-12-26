import { createDom } from './dom.ts';

export function dashboardControls() {
  const { el, box, svg } = createDom();
  const paths = {
    back: 'm14 5-7 7 7 7', next: 'm10 5 7 7-7 7',
    logo: 'M3 5h9m5 0h4M3 12h4m5 0h9M3 19h10m5 0h3M16 2v6M8 9v6M14 16v6',
    sidebar: 'M7 4h10q4 0 4 4v8q0 4-4 4H7q-4 0-4-4V8q0-4 4-4ZM15 4v16',
    refresh: 'M20.5 15a9 9 0 1 1-2.14-9.36L21 8M21 2.5V8h-5.5',
    clock: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9 M12 7v5l3 2',
    history: 'M3 11a9 9 0 1 1 2.4 7.1M3 5v6h6m3-4v5l3.5 2',
    layers: 'm12 3 10 5-10 5L2 8ZM2 12l10 5 10-5M2 16l10 5 10-5',
    requests: 'M2 16h9m-4-4 4 4-4 4M22 8H11m4-4-4 4 4 4',
    receipt: 'M5 20V3l2 1 2-1 3 1 3-1 2 1 2-1v16q0 2-2 2H5q-2 0-2-2v-2h12v2q0 2 2 2M8 8h8M8 12h5',
    calendar: 'M6 5h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V8q0-3 3-3M7 3v4M17 3v4M3 10h18M8 14h.5m3.5 0h.5m3.5 0h.5M8 17.5h.5m3.5 0h.5',
    announcement: 'm3 9 4-.5 12-5v16l-12-5-4-.5Z M7 9v5.5l1.8 6h3l-1.4-4.6 M22 10v3',
    card: 'M5 5h14q3 0 3 3v8q0 3-3 3H5q-3 0-3-3V8q0-3 3-3 M2 10h20M6 15h4',
    external: 'M6 18 18 6M7 6h11v11',
  };
  function icon(name: keyof typeof paths) {
    const symbol = svg('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    symbol.append(svg('path', { d: paths[name] }));
    return symbol;
  }
  function dial(fraction: number | null, label: string) {
    const face = svg('svg', { viewBox: '0 0 124 124', fill: 'none', role: 'img' });
    const polar = (r: number, n: number) => {
      const angle = (135 + n * 270) * Math.PI / 180;
      return { x: 62 + r * Math.cos(angle), y: 62 + r * Math.sin(angle) };
    };
    function arc(n: number, color: string) {
      const a = polar(52, 0), b = polar(52, n);
      face.append(svg('path', { d: 'M' + a.x + ' ' + a.y + ' A52 52 0 ' + (n > 2 / 3 ? 1 : 0) +
        ' 1 ' + b.x + ' ' + b.y, stroke: color, 'stroke-width': 3.5, 'stroke-linecap': 'round' }));
    }
    arc(1, 'var(--line)');
    for (let i = 0; i <= 36; i++) {
      const a = polar(48, i / 36), b = polar(i % 6 ? 46 : 42, i / 36);
      face.append(svg('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: 'currentColor', opacity: i % 6 ? .19 : .42 }));
    }
    if (fraction != null) {
      const t = Math.min(1, Math.max(0, fraction));
      arc(t, 'var(--accent)');
      const p = polar(52, t);
      face.append(svg('circle', { cx: p.x, cy: p.y, r: 9, fill: 'var(--glow)' }),
        svg('circle', { cx: p.x, cy: p.y, r: 5, fill: 'var(--accent)', stroke: 'var(--paper)' }));
    }
    const value = svg('text', { x: 62, y: 68, 'text-anchor': 'middle' });
    value.textContent = fraction == null ? '—' : Math.round(fraction * 100) + '%';
    face.setAttribute('aria-label', label + ' ' + value.textContent);
    face.append(value);
    return box('dial', face, label);
  }
  function button(text: string, cls: string, click?: () => void, glyph?: keyof typeof paths) {
    const node = el('button', cls, text);
    node.type = 'button';
    if (glyph) node.prepend(icon(glyph));
    if (click) node.onclick = e => { if (e.isTrusted) click(); };
    return node;
  }
  function refreshButton(click: () => void) {
    let lastClick = -Infinity;
    const node = button('', 'border round', () => {
      if (node.disabled || !node.isConnected || node.closest('[hidden]')) return;
      lastClick = Date.now();
      node.disabled = true;
      node.setAttribute('aria-busy', 'true');
      click();
    }, 'refresh');
    function update(name: string, loading: boolean, blocked = false, title = name) {
      if (blocked) lastClick = -Infinity;
      const elapsed = Date.now() - lastClick;
      const cooling = elapsed >= 0 && elapsed < 2500;
      node.disabled = blocked || loading || cooling;
      node.setAttribute('aria-label', name);
      node.setAttribute('aria-busy', String(loading || (cooling && elapsed < 600)));
      node.title = loading ? '正在刷新…' : title;
    }
    return { node, update };
  }
  return { icon, dial, button, refreshButton };
}
