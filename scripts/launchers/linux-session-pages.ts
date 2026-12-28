import type { DesktopPipe } from '../desktop-pipe.ts';
import { activityExpression, desktopActivity } from '../../src/adapters/desktop/desktop-activity.ts';
import { isReason, type Reason } from './linux-diagnostics.ts';

type Target = { type: string; url: string; targetId: string };
type Frame = { id: string; loaderId: string; url: string; parentId?: string };
type Binding = { target: string; frame?: Frame; world?: number; objects: Set<string> };

// The desktop router keeps its SPA state in memory. Never match an app:
// prefix alone, a secondary utility document, or an embedded browser page.
function mainPage(value: unknown): value is string {
  return typeof value === 'string' && /^app:\/\/-\/(?:index\.html)?(?:\?[^#\s]*)?$/.test(value);
}

// Serialized into the target. No text, account, editor contents or route
// details are returned to the host. Recheck in the same task as each script
// because an in-document sign-out need not change the frame or loader.
export function desktopShell() {
  return top === self && location.protocol === 'app:' && location.host === '-' &&
    (location.pathname === '/index.html' || location.pathname === '/') &&
    document.readyState !== 'loading' &&
    !document.querySelector('[data-desktop-login-surface],[data-login-web-auth-control=true],[data-testid=login-button],' +
      'input[type=password],input[type=email],input[autocomplete=one-time-code],input[name=username][autocomplete=email],' +
      'a[href*="auth.openai.com"]:not([data-app-action-timeline-scroll] *,[data-content-search-turn-key] *),' +
      '[data-onboarding-layout],[data-onboarding-welcome-pane],body[data-desktop-starting]') &&
    !!document.querySelector('[data-app-shell-main-pane],[data-app-shell-main-surface]') &&
    !!document.querySelector('[data-codex-composer-root],[data-sidebar-primary-navigation],' +
      '[data-sidebar-navigation-root],[data-sidebar-nav-list],[data-app-shell-focus-area=main]');
}

const guard = '(' + desktopShell.toString() + ')()';
const ownedPage = 'document.querySelectorAll("[data-codex-powertools-page]").length === 1';
// This check supplements the native activity observer. Neither a missing
// composer nor an idle task list proves the user has finished editing.
export function surfaceIssue(): Reason | undefined {
  if (document.readyState !== 'complete') return 'surface';
  if (document.querySelector('[data-codex-powertools-page]:not([hidden]),[data-codex-powertools-nav][aria-expanded=true],' +
      '[data-codex-powertools-update]:not([hidden])')) return 'panel';
  if (document.querySelector('[data-composer-attachment],[data-attachment-id]')) return 'attachment';
  if (document.querySelector('[data-composer-request-card],[data-approval-request],[data-user-input-request]')) return 'approval';
  // This code also runs as a serialized function in the desktop document.
  function popupIssue(): Reason | undefined {
    if (document.querySelector('dialog[open]')) return 'popup-native';
    const controls = 'button,a[href],area[href],input,textarea,select,iframe,object,embed,summary,details,' +
      'audio[controls],video[controls],[contenteditable],[autofocus],[onclick],[draggable=true],' +
      '[aria-haspopup],[aria-modal=true],[data-sidebar-preview-action]';
    const interactive = (el: Element) => el.contains(document.activeElement) || el.matches(controls) ||
      el.querySelector(controls + ',[tabindex],[popover],dialog,[role]:not([role=presentation],[role=none],[role=img])');
    for (const el of document.querySelectorAll(':popover-open')) {
      // The hint attribute alone says nothing about interactive children.
      if (!el.matches('[role=tooltip]:not([tabindex])') || interactive(el) ||
          getComputedStyle(el).pointerEvents !== 'none' ||
          [...el.querySelectorAll('*')].some(child => getComputedStyle(child).pointerEvents !== 'none'))
        return 'popup-popover';
    }
    for (const popup of document.querySelectorAll('[role=dialog],[role=alertdialog],[role=menu]')) {
      // Preserve explicitly closed, layout-free portals only if they have no pending input.
      const closed = popup.closest('[hidden],[data-state=closed],dialog:not([open])');
      if (closed && getComputedStyle(closed).display === 'none' && !popup.getClientRects().length &&
          !popup.contains(document.activeElement) && !popup.querySelector('[contenteditable],input,textarea,select')) continue;
      if (popup.matches('[role=menu]')) return 'popup-menu';
      // A thread card can outlive its row. Identify the exact non-modal
      // layout before considering visibility. A hidden wrapper alone is
      // insufficient evidence for other dialogs, editors and menus.
      if (!popup.matches('[data-radix-popper-content-wrapper] > div[role=dialog]:is([data-state=open],[data-state=closed])' +
            '[aria-label][data-align=start]:is([data-side=right],[data-side=left])') ||
          !popup.querySelector(':scope > div[role=presentation]:only-child > div[id].flex.flex-col.text-start:only-child'))
        return 'popup-dialog';
      if (popup.matches('[tabindex]:not([tabindex="-1"]),[popover],:hover') || interactive(popup))
        return 'popup-preview';
      const wrapper = getComputedStyle(popup.parentElement!);
      if (!popup.getClientRects().length && (wrapper.display === 'none' || getComputedStyle(popup).display === 'none'))
        continue;
      // Radix hideWhenDetached retains the box and data-state=open.
      // A descendant can override inherited visibility/pointer-events.
      if (wrapper.visibility === 'hidden') {
        if (wrapper.pointerEvents !== 'none') return 'popup-preview';
        for (const el of [popup, ...popup.querySelectorAll('*')]) {
          const css = getComputedStyle(el);
          if (css.visibility !== 'hidden' || css.pointerEvents !== 'none') return 'popup-preview';
        }
        continue;
      }
      if (!popup.matches('[data-state=open]') || !document.querySelector('[data-sidebar-archive-thread-id]:hover'))
        return 'popup-preview-unanchored';
    }
  }
  const popup = popupIssue();
  if (popup) return popup;
  // ProseMirror renders next-message predictions inside an EMPTY paragraph.
  // They contribute textContent and can add an IMG separator. Accept only a
  // zero-size decoration belonging to this exact, still empty document.
  // Keep this helper inside the function serialized into the native page.
  type Paragraph = { type: { name: string }; childCount: number; content: { size: number } };
  type Doc = Paragraph & { firstChild?: Paragraph };
  type Descriptor = { dom: Element; contentDOM?: Element; node?: Doc; parent?: Descriptor; size: number };
  const descriptor = (el: Element) => (el as Element & { pmViewDesc?: Descriptor }).pmViewDesc;
  function emptyPrediction(editor: Element, root: Descriptor, paragraph: Paragraph) {
    const p = editor.firstElementChild;
    if (root.dom !== editor || root.contentDOM !== editor || !editor.matches('.ProseMirror') ||
        editor.childNodes.length !== 1 || !p?.matches('p')) return false;
    const block = descriptor(p);
    if (!block || block.dom !== p || block.parent !== root || block.node !== paragraph) return false;
    const widget = p.firstElementChild;
    if (!widget?.matches('span.ProseMirror-widget[data-cumberbatch][contenteditable=false]') ||
        !widget.matches('[inert][aria-hidden=true],[data-inline-prompt][role=button][tabindex="-1"]') ||
        !widget.querySelector(':scope > span.cumberbatch-content') ||
        widget.querySelector('[contenteditable]:not([contenteditable=false]),textarea,input,select')) return false;
    const mark = descriptor(widget);
    if (!mark || mark.dom !== widget || mark.parent !== block || mark.size !== 0) return false;
    // A DOM edit may precede its model transaction, including during IME.
    // Do not strip text, trim whitespace or skip hidden or additional editors.
    const nodes = p.childNodes;
    return nodes[0] === widget && p.lastChild === p.lastElementChild &&
      !!p.lastElementChild?.matches('br.ProseMirror-trailingBreak') &&
      (nodes.length === 2 || (nodes.length === 3 && nodes[1] === widget.nextElementSibling &&
        !!widget.nextElementSibling?.matches('img.ProseMirror-separator[alt=""]:not([src]):not([srcset])')));
  }
  function draft(editor: Element): Reason | undefined {
    const root = descriptor(editor);
    const model = root?.node;
    const p = model?.firstChild;
    const empty = model?.type?.name === 'doc' && model.childCount === 1 &&
      p?.type?.name === 'paragraph' && p.childCount === 0 && p.content?.size === 0;
    const inactive = !!editor.closest('[data-app-shell-active-page=false],[hidden]');
    if (root && !empty) return inactive ? 'draft-inactive' : 'draft';
    if (!editor.textContent?.length && !editor.querySelector(':not(p,br)')) return;
    if (empty && root && emptyPrediction(editor, root, p)) return;
    if (inactive) return 'draft-inactive';
    if (editor.querySelector('[data-cumberbatch]')) return 'draft-preview';
    return editor.textContent?.length ? 'draft' : 'draft-node';
  }
  const roots = document.querySelectorAll('[data-codex-composer-root]');
  if (!roots.length) return 'no-composer';
  for (const root of roots) {
    const editors = root.querySelectorAll('[data-codex-composer][contenteditable=true]');
    if (!editors.length) return 'no-composer';
    for (const editor of editors) {
      const issue = draft(editor);
      if (issue) return issue;
    }
  }
  for (const field of document.querySelectorAll<HTMLInputElement>('textarea,input[type=file]')) {
    if (field.value || field.files?.length) return 'field';
  }
}

const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
function denied(): never { throw new Error('Unverified desktop document'); }

// Keep a separate observer across the handover. Its sessions are pinned to
// the original loader even when both workers have detached from that page.
export function handoverActivity(pipe: DesktopPipe, windows: ReadonlySet<string>, note: (issue: Reason) => void) {
  return desktopActivity(scopedDocuments(pipe, windows, note));
}

// Only a read-only diagnostic or consent preflight runs while Settings is open.
// The installer always samples the stricter handover observer independently.
export function settingsActivity(pipe: DesktopPipe, windows: ReadonlySet<string>) {
  return desktopActivity(scopedDocuments(pipe, windows, undefined, true));
}

// The production worker already scopes sessions to its MessagePort. Limit
// that worker further to verified top-level desktop documents on Linux.
export function desktopDocuments(pipe: DesktopPipe): DesktopPipe {
  return scopedDocuments(pipe);
}

function scopedDocuments(pipe: DesktopPipe, windows?: ReadonlySet<string>, note?: (issue: Reason) => void, probe=false): DesktopPipe {
  let targets = new Map<string, string>();
  const sessions = new Map<string, Binding>();
  const checkOwner = guard + ' && ' + ownedPage;
  const refusal = '!(' + guard + ') ? "surface" : !(' + ownedPage + ') ? "ownership" : ' +
    (probe ? 'undefined' : '(' + surfaceIssue.toString() + ')()');
  function observe(answer: {result?: {value?: unknown}; exceptionDetails?: unknown}) {
    if (!note) return;
    const value = answer.result?.value;
    if (isReason(value)) note(value);
    else if (value && typeof value === 'object' && 'issue' in value && isReason(value.issue)) note(value.issue);
    else if (value === false) note('stability');
    else if (answer.exceptionDetails) note('surface');
  }

  async function frame(session: string, binding: Binding) {
    const old = binding.frame;
    const tree = await pipe.rpc<{ frameTree?: { frame?: Frame } }>('Page.getFrameTree', {}, session);
    const current = tree?.frameTree?.frame;
    if (!current || current.parentId !== undefined || !validId(current.id) || !validId(current.loaderId) ||
        !mainPage(current.url) || targets.get(binding.target) !== current.url ||
        (old && (old.id !== current.id || old.loaderId !== current.loaderId)) ||
        sessions.get(session) !== binding) {
      note?.('navigation');
      denied();
    }
    binding.frame = current;
    return current;
  }

  return {
    signal: pipe.signal, close: () => {},
    async rpc<T>(method: string, params: Record<string, unknown> = {}, session?: string): Promise<T> {
      pipe.signal.throwIfAborted();
      if (session === undefined) {
        if (method === 'Target.getTargets') {
          const { targetInfos } = await pipe.rpc<{ targetInfos: Target[] }>(method);
          const pages = targetInfos.filter(t => t?.type === 'page' && validId(t.targetId) && mainPage(t.url));
          targets = new Map(pages.map(t => [t.targetId, t.url]));
          if (targets.size !== pages.length || (windows && (targets.size !== windows.size ||
              pages.some(t => !windows.has(t.targetId)) ||
              targetInfos.some(t => t?.type === 'page' && t.url.startsWith('app:') && !mainPage(t.url))))) {
            note?.('window-set');
            targets.clear();
            denied();
          }
          return { targetInfos: pages.map(({ type, targetId, url }) => ({ type, targetId, url: url.split('?')[0] })) } as T;
        }
        if (method === 'Target.attachToTarget') {
          const target = params.targetId;
          if (!validId(target) || !targets.has(target) || params.flatten !== true) denied();
          const { sessionId } = await pipe.rpc<{ sessionId: string }>(method, { targetId: target, flatten: true });
          if (!validId(sessionId) || sessions.has(sessionId)) denied();
          sessions.set(sessionId, { target, objects: new Set() });
          return { sessionId } as T;
        }
        if (method === 'Target.detachFromTarget') {
          const id = params.sessionId;
          if (!validId(id) || !sessions.delete(id)) denied();
          return pipe.rpc<T>(method, { sessionId: id });
        }
        denied();
      }

      const binding = sessions.get(session);
      if (!binding) denied();
      if (method === 'Page.getFrameTree') {
        const { id, url } = await frame(session, binding);
        return { frameTree: { frame: { id, url: url.split('?')[0] } } } as T;
      }
      if (!windows && method === 'Page.createIsolatedWorld') {
        if (binding.world || !binding.frame || params.frameId !== binding.frame.id ||
            params.worldName !== 'CodexPowertools.DesktopBridge') denied();
        const { executionContextId } = await pipe.rpc<{ executionContextId: number }>(
          method, { frameId: binding.frame.id, worldName: params.worldName }, session);
        if (!Number.isSafeInteger(executionContextId) || executionContextId < 1) denied();
        await frame(session, binding);
        const ready = await pipe.rpc<{ result?: { value?: boolean }; exceptionDetails?: unknown }>(
          'Runtime.evaluate', { contextId: executionContextId, expression: guard, returnByValue: true, silent: true }, session);
        if (ready.exceptionDetails || ready.result?.value !== true) denied();
        binding.world = executionContextId;
        return { executionContextId } as T;
      }
      if (!binding.world && !windows) denied();
      if (method === 'Runtime.releaseObject' || method === 'Runtime.callFunctionOn') {
        const id = params.objectId;
        if (!validId(id) || !binding.objects.has(id)) denied();
        if (method === 'Runtime.releaseObject') binding.objects.delete(id);
        // A remote object is already pinned to its document. Refuse a stale
        // read after navigation, while still allowing the observer to close.
        else if (params.functionDeclaration !== (windows ? 'function(){this.close();return true}' : 'function(){this.dispose()}')) {
          if (typeof params.functionDeclaration !== 'string') denied();
          await frame(session, binding);
          const condition = windows ? 'const problem=' + refusal + '; if(problem) return problem;' : 'if (' + checkOwner + ') ';
          params = { ...params, functionDeclaration: 'function(){' + condition +
            'return (' + params.functionDeclaration + ').apply(this,arguments)}' };
          const answer = await pipe.rpc<{result?: {value?: unknown}}>(method, params, session);
          observe(answer);
          return answer as T;
        }
        return pipe.rpc<T>(method, params, session);
      }
      if (!windows && method === 'Page.bringToFront') {
        await frame(session, binding);
        return pipe.rpc<T>(method, {}, session);
      }
      if (method !== 'Runtime.evaluate' || params.silent !== true || typeof params.expression !== 'string') denied();
      if (windows && params.expression !== activityExpression()) denied();
      const inWorld = params.contextId !== undefined;
      if (inWorld && params.contextId !== binding.world) denied();
      await frame(session, binding);
      // A default-world observer must see our installation in this document.
      // The final URL/surface check and the evaluation are synchronous.
      const check = inWorld ? guard : checkOwner;
      const expression = windows
        ? '{const problem=' + refusal + '; if(problem){problem}else{\n' + activityExpression(true) + '\n}}'
        : 'if (' + check + ') {\n' + params.expression + '\n}';
      const answer = await pipe.rpc<{ result?: { objectId?: string; value?: unknown } }>(method, {
        expression, ...(inWorld ? { contextId: binding.world } : {}), silent: true,
        awaitPromise: params.awaitPromise === true, returnByValue: params.returnByValue === true,
      }, session);
      observe(answer);
      if (validId(answer.result?.objectId)) binding.objects.add(answer.result.objectId);
      return answer as T;
    },
  };
}
