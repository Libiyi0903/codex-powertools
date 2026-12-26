import { randomUUID } from 'node:crypto';
import type { Workspace } from '../../adapters/local-session/thread-index.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { ChatReply, ChatRequest } from '../../contracts/enhancement-view.ts';
import type { ExtensionFlags } from '../../contracts/enhancements.ts';
import { extensionChatHistory } from '../session/extension-chat.ts';
import type { Request, HandoffHost } from '../session-handoff/host.ts';

// Each request is scoped to a single pane revision. The dashboard and periodic
// analytics never receive turns. A cancelled operation cannot feed its successor.
export class ChatRead {
  readonly #pane = randomUUID();
  #active?: { seq:number; signature:string; controller:AbortController; result?:ChatReply; valid:()=>boolean };
  cancel() {
    this.#active?.controller.abort();
    this.#active = undefined;
  }
  request(action: ChatRequest, workspace: Workspace, owner: QuotaOwner, salt:string, home:string,
      flags: ExtensionFlags, current:()=>boolean, wake:()=>void): ChatReply | undefined {
    const {seq,kind} = action;
    if (!Number.isSafeInteger(seq) || seq < 1 || !current() ||
        !(kind === 'facts' ? flags.exportChat || flags.handoff : flags.exportChat)) {
      this.cancel();
      return {seq};
    }
    const signature = JSON.stringify([kind,action.snapshot,action.keys]);
    if (this.#active?.seq === seq) {
      if (this.#active.signature !== signature || !this.#active.valid()) { this.cancel(); return {seq}; }
      const data = this.#active.result;
      this.#active.result = undefined;
      return data;
    }
    this.cancel();
    const controller = new AbortController();
    const valid = () => !controller.signal.aborted && current();
    this.#active = {seq,controller,valid,signature};
    const source = {version:1 as const,scope:owner.binding,generation:1,window:'bound',pane:this.#pane,
      project:workspace.cwd,thread:workspace.threadId};
    const req: Request = {source,operation:String(seq),revision:seq,signal:controller.signal};
    const port: Partial<HandoffHost> = extensionChatHistory(workspace,salt,owner,valid,home);
    const read = async ():Promise<ChatReply> => {
      if (kind === 'list' && port.list) {
        const result = await port.list(req,null);
        if (result.next !== null || result.total !== result.entries.length) return {seq};
        return {seq,snapshot:result.snapshot,keys:result.entries.map(e=>e.key).reverse()};
      }
      if (kind === 'read' && port.read && action.snapshot && Array.isArray(action.keys)) {
        const result = await port.read(req,action.snapshot,action.keys);
        if (result.complete === true && result.visibleFinalOnly === true && action.snapshot === result.snapshot)
          return {seq,snapshot:result.snapshot,turns:result.turns,complete:true};
      }
      if (kind === 'facts') return {seq,facts:(await port.facts?.(req))?.facts ?? {}};
      return {seq};
    };
    void read().catch(() => kind === 'facts' ? {seq,facts:{}} : {seq}).then(result=>{
      if (this.#active?.controller === controller && valid()) {
        this.#active.result = result;
        wake();
      }
    });
  }
}
