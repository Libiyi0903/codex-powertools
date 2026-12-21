// Serialized once per isolated page and shared by the standalone previews.
export function createDom() {
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: (Node | string)[]) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.append(...children);
    return node;
  }
  function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  const box = (cls: string, ...children: (Node | string)[]) => el('div', cls, ...children);
  const span = (text: string, cls = '') => el('span', cls, text);
  return { el, box, span, svg };
}
