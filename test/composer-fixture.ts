// Only serialize this synthetic composer into our empty, temporary test profile.
export function fixture(id: string) {
  if (!document.body || document.querySelector('[data-codex-composer-root]')) return false;
  const root = document.createElement('section');
  root.setAttribute('data-codex-composer-root', '');
  root.dataset.composerPlacement = 'thread';
  // The empty login surface can disable pointer events on the body. Make
  // the synthetic buttons and footer participate in normal hit testing.
  root.style.cssText = 'display:block;position:fixed;bottom:20px;left:14px;width:min(540px,95vw);background:white;z-index:10;pointer-events:auto';
  const editor = document.createElement('div');
  editor.contentEditable = 'true';
  editor.dataset.codexComposer = 'true';
  editor.textContent = 'test draft';
  const portal = document.createElement('div');
  portal.dataset.aboveComposerPortal = 'true';
  portal.dataset.aboveComposerConversationId = id;
  editor.style.cssText = 'display:block;min-height:34px';
  const rail = document.createElement('div');
  rail.dataset.composerFooterResponsive = '';
  rail.style.cssText = 'height:40px;display:flex;align-items:center;justify-content:space-between';
  const button = document.createElement('button');
  button.textContent = '+';
  button.style.cssText = 'width:36px;height:30px';
  const approval = button.cloneNode(true) as HTMLElement, model = button.cloneNode(true) as HTMLElement;
  const send = button.cloneNode(true) as HTMLElement;
  approval.textContent = '批准';
  model.textContent = 'GPT';
  model.style.marginLeft = 'auto';
  send.textContent = '↑';
  rail.append(button, approval, model, send);
  root.append(portal, editor, rail);
  document.body.append(root);
  const host = () => root.querySelector<HTMLElement>('[data-codex-powertools]')!;
  const ui = (selector: string) => host().shadowRoot!.querySelector<HTMLElement>(selector);
  const gitHost = () => root.querySelector<HTMLElement>('[data-codex-powertools-git]');
  const original = rail.outerHTML;
  const nativeIntact = () => rail.outerHTML === original && root.contains(rail) &&
    [button, approval, model, send].every((el, i) => rail.children[i] === el);
  const inline = () => {
    const b = host().getBoundingClientRect(), r = rail.getBoundingClientRect();
    const gap = host().hasAttribute('data-dense') ? 1 : 6;
    return b.top >= r.top && b.bottom <= r.bottom && Math.abs(b.top + b.bottom - r.top - r.bottom) < 3 &&
      Math.abs(b.left - approval.getBoundingClientRect().right - gap) < 0.5 && b.right <= model.getBoundingClientRect().left - 4 &&
      host().style.visibility === 'visible' && root.getBoundingClientRect().bottom === r.bottom &&
      document.elementFromPoint(b.left + 10, b.top + b.height / 2) === host();
  };
  const git = (selector: string) => gitHost()?.shadowRoot?.querySelector<HTMLElement>(selector);
  Object.assign(globalThis, { fixture: { root, editor, portal, rail, model, host, ui, gitHost, git, nativeIntact, inline } });
  return true;
}
