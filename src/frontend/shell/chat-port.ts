import type { ChatReply, ChatRequest, EnhancementView } from '../../contracts/enhancement-view.ts';
import type { HandoffHost, Request, Source } from '../../backend/session-handoff/host.ts';
import { createSessionHandoff } from '../../backend/session-handoff/session.ts';
import { mountSessionHandoff } from '../session-handoff/panel.ts';

// Injected as source. The isolated UI receives a read-only port, never a general
// host RPC, a path-based reader or access to a different pane's draft.
export function mountChatPort(bar: HTMLElement, notify: () => void, hide: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chip';
  button.hidden = true;
  button.setAttribute('aria-haspopup','dialog');
  const icon = document.createElementNS('http://www.w3.org/2000/svg','svg');
  icon.setAttribute('viewBox','0 0 20 20');
  icon.setAttribute('width','16');
  icon.setAttribute('height','16');
  icon.setAttribute('aria-hidden','true');
  const path = document.createElementNS(icon.namespaceURI,'path');
  path.setAttribute('d','M8 3H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3M9 11l8-8M11 3h6v6');
  path.setAttribute('fill','none');
  path.setAttribute('stroke','currentColor');
  path.setAttribute('stroke-width','1.7');
  path.setAttribute('stroke-linejoin','round');
  path.setAttribute('stroke-linecap','round');
  icon.append(path);
  button.append(icon);
  let flags: EnhancementView['flags'] | undefined;
  let sequence = 0;
  let dialog: HTMLDialogElement | undefined;
  let panel: ReturnType<typeof mountSessionHandoff> | undefined;
  let session: ReturnType<typeof createSessionHandoff> | undefined;
  let source: Source | null = null;
  let invalidate: (()=>void) | undefined;
  let pending: { data: ChatRequest; done: (reply?: ChatReply) => void } | undefined;
  function close() {
    source = null;
    pending?.done();
    invalidate?.();
    panel?.dispose();
    panel = undefined;
    invalidate = undefined;
    session = undefined;
    dialog?.close();
    dialog?.remove();
    dialog = undefined;
  }
  function ask(req:Request, data:Omit<ChatRequest,'seq'>) {
    return new Promise<ChatReply>((resolve,reject) => {
      if (!source || req.signal.aborted || pending || req.source.scope !== source.scope) {
        reject(new Error('Inactive pane')); return;
      }
      const seq = ++sequence;
      const abort = () => done();
      const timer = window.setTimeout(abort,15_000);
      function done(reply?: ChatReply) {
        if (pending?.data.seq !== seq) return;
        pending = undefined;
        window.clearTimeout(timer);
        req.signal.removeEventListener('abort',abort);
        if (source && reply?.seq === seq && !req.signal.aborted) resolve(reply);
        else reject(new Error('Selection expired'));
      }
      pending = {data:{...data,seq},done};
      req.signal.addEventListener('abort',abort,{once:true});
      notify();
    });
  }
  const receipt = ({operation,revision,source}: Request) => ({operation,revision,source});
  button.onclick = event => {
    if (!event.isTrusted || dialog || button.hidden || !flags || !button.isConnected) return;
    hide();
    const binding = crypto.randomUUID();
    source = {version:1,scope:binding,generation:1,window:binding,pane:binding,thread:binding,project:binding};
    const host: HandoffHost = {
      current:()=>source?.scope === binding && button.isConnected ? source : null,
      onInvalidate(stop) {
        invalidate = stop;
        return () => { if (invalidate === stop) invalidate = undefined; };
      },
      capabilities:{history:true},
      async list(req,cursor) {
        if (cursor !== null) throw new Error('Unexpected page');
        const {snapshot,keys} = await ask(req,{kind:'list'});
        if (!snapshot || !keys) throw new Error('History unavailable');
        return {...receipt(req),snapshot,total:keys.length,next:null,
          entries:keys.map((key,i)=>({key,position:i+1})).reverse()};
      },
      async read(req,snapshot,keys) {
        const result = await ask(req,{kind:'read',snapshot,keys});
        if (result.complete !== true || !result.turns || result.snapshot !== snapshot) throw new Error('Changed selection');
        return {...receipt(req),snapshot,turns:result.turns,visibleFinalOnly:true,complete:result.complete};
      },
      async facts(req) {
        const reply = await ask(req,{kind:'facts'});
        return {...receipt(req),facts:reply.facts ?? {}};
      },
    };
    session = createSessionHandoff(host,{...flags,enabled:true});
    dialog = document.createElement('dialog');
    dialog.style.cssText = 'margin:auto;border:1px solid var(--line);border-radius:18px;width:min(620px,94vw);max-height:88vh;overflow:auto;padding:6px;background:var(--paper);color:var(--ink);box-shadow:var(--shadow);user-select:text;pointer-events:auto';
    dialog.setAttribute('aria-label',button.title);
    dialog.oncancel = e => { e.preventDefault(); close(); };
    for (const event of ['keydown','keyup','input','beforeinput','paste','copy','cut']) {
      dialog.addEventListener(event, e => e.stopPropagation());
    }
    bar.after(dialog);
    panel = mountSessionHandoff(dialog,session,{close});
    dialog.showModal();
  };
  function update(view?: EnhancementView) {
    const next = view?.version === 1 && view.verified && (view.flags.exportChat || view.flags.handoff) ? view.flags : undefined;
    if (!next || next.handoff !== flags?.handoff || next.exportChat !== flags?.exportChat) close();
    flags = next;
    if (!next) { button.hidden = true; button.remove(); return; }
    if (!button.isConnected) bar.append(button);
    button.hidden = false;
    button.title = next.handoff && next.exportChat ? '对话导出与任务交接' : next.handoff ? 'AI 任务交接' : '导出 Markdown';
    button.setAttribute('aria-label',button.title);
    if (view?.chat && pending?.data.seq === view.chat.seq) pending.done(view.chat);
  }
  return { update, request:()=>pending?.data, dispose(){ close(); button.remove(); } };
}
