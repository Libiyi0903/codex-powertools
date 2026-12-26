import type { ActivityMonitor, ActivitySnapshot } from '../../backend/maintenance/idle-update.ts';
import { isDotIssue } from '../../backend/maintenance/dot-issues.ts';
import { observeDesktopActivity } from './desktop-activity-page.ts';
import { dotProof } from './dot-activity.ts';
import type { Rpc } from './desktop-requests.ts';

type Page = {sessionId:string; objectId?:string; generation?:number};
type Target = {targetId:string; type:string; url:string};

export function activityExpression(diagnostic = false) {
  return '('+observeDesktopActivity.toString()+')(15000,'+dotProof.toString()+(diagnostic?',true':'')+')';
}

// Independent CDP sessions survive both workers' pause/dispose. A page handle
// is tied to its original execution context, so navigation invalidates it.
export function desktopActivity(pipe: {rpc: Rpc; signal: AbortSignal}): ActivityMonitor {
  const {rpc,signal}=pipe;
  const pages=new Map<string,Page>();
  // An outstanding task does not finish when the user switches pages. Keep
  // this veto across a transient loss of the renderer's observer.
  const busyDotPages=new Set<string>();
  let epoch=0, generation=0, sampling=false;
  async function targets() {
    const {targetInfos}=await rpc<{targetInfos:Target[]}>('Target.getTargets');
    const ids=targetInfos.filter(t=>t.type==='page' && t.url.startsWith('app:')).map(t=>t.targetId);
    if (!ids.length || ids.some(id=>!id) || ids.length!==new Set(ids).size) throw new Error('No stable targets');
    return ids;
  }
  async function call<T>(page:Page, functionDeclaration:string, args:number[]=[]) {
    const result=await rpc<{result?:{value?:T};exceptionDetails?:unknown}>('Runtime.callFunctionOn',{
      objectId:page.objectId, functionDeclaration, arguments:args.map(value=>({value})),
      returnByValue:true, silent:true, awaitPromise:true,
    },page.sessionId);
    if (result.exceptionDetails || result.result?.value===undefined) throw new Error('Page changed');
    return result.result.value;
  }
  async function release(page:Page) {
    if (page.objectId) {
      await call(page,'function(){this.close();return true}').catch(()=>{});
      await rpc('Runtime.releaseObject',{objectId:page.objectId},page.sessionId).catch(()=>{});
    }
    await rpc('Target.detachFromTarget',{sessionId:page.sessionId}).catch(()=>{});
  }
  function close() {
    signal.removeEventListener('abort',close);
    epoch++;
    generation++;
    for (const page of pages.values()) void release(page);
    pages.clear();
  }
  async function attach(id:string, run:number) {
    const {sessionId}=await rpc<Page>('Target.attachToTarget',{targetId:id,flatten:true});
    const page:Page={sessionId};
    try {
      const info=await rpc<{frameTree:{frame:{url:string}}}>('Page.getFrameTree',{},sessionId);
      if (run!==epoch || !info.frameTree.frame.url.startsWith('app:')) throw new Error('Page changed');
      const result=await rpc<{result?:{objectId?:string};exceptionDetails?:unknown}>('Runtime.evaluate',{
        expression:activityExpression(),returnByValue:false,silent:true,
      },sessionId);
      page.objectId=result.result?.objectId;
      if (run!==epoch || result.exceptionDetails || !page.objectId) throw new Error('Observer unavailable');
      pages.set(id,page);
      generation++;
      return page;
    } catch(error) {
      void release(page);
      throw error;
    }
  }
  function same(ids:string[]) {
    return ids.length===pages.size && ids.every(id=>pages.has(id));
  }
  async function sample(confirm=false):Promise<ActivitySnapshot> {
    if (sampling || signal.aborted) return {state:'unknown',generation:++generation};
    signal.addEventListener('abort',close,{once:true});
    sampling=true;
    const run=epoch;
    let dot:ActivitySnapshot['dot'];
    let dotIssue:ActivitySnapshot['dotIssue'];
    try {
      const ids=await targets();
      if (run!==epoch || pages.size && !same(ids)) throw new Error('Window set changed');
      for(const id of busyDotPages)if(!ids.includes(id))busyDotPages.delete(id);
      let primary=false;
      const states=await Promise.all(ids.map(async id=>{
        const page=pages.get(id)??await attach(id,run);
        const s=await call<ActivitySnapshot & {auxiliary?:true}>(page,
          confirm?'function(){return this.sample(true)}':'function(){return this.sample()}');
        if(s.auxiliary===undefined)primary=true;
        else if(s.auxiliary!==true || s.dot!==undefined)throw new Error('Invalid detached window');
        if (!Number.isSafeInteger(s.generation) || s.generation<(page.generation??0) || !['busy','idle','unknown'].includes(s.state) ||
            (s.dot!==undefined && !['busy','idle','unknown'].includes(s.dot)))
          throw new Error('Invalid sample');
        if (s.dot && (dot===undefined || s.dot==='unknown' || (s.dot==='busy' && dot==='idle'))) dot=s.dot;
        if (s.dotIssue!==undefined) {
          if (s.dot!=='unknown' || !isDotIssue(s.dotIssue)) throw new Error('Invalid Dot diagnostic');
          dotIssue??=s.dotIssue;
        }
        if (run!==epoch)throw new Error('Observer replaced');
        if(s.dot==='busy')busyDotPages.add(id);
        if(!s.dot && busyDotPages.has(id)){
          dot='unknown';
          dotIssue??='subscription';
          return 'unknown';
        }
        if(s.dot==='idle' && s.state!=='unknown')busyDotPages.delete(id);
        if (s.generation!==page.generation) generation++;
        page.generation=s.generation;
        return s.state;
      }));
      if (!same(await targets()) || run!==epoch) throw new Error('Window set changed');
      if (!primary || states.includes('unknown') || dot==='unknown') throw new Error('Incomplete or expired observer');
      if (states.includes('busy') || dot==='busy') return {state:'busy',generation:++generation,...dot?{dot}:{}};
      // An early responder may have received input while a slower page was busy.
      const stable=await Promise.all([...pages.values()].map(page=>
        call<boolean>(page,'function(n){return this.stable(n)}',[page.generation!])));
      if (!stable.every(ok=>ok===true) || !same(await targets()) || run!==epoch)
        throw new Error('Activity during snapshot');
      return {state:'idle',generation,...dot?{dot}:{}};
    } catch {
      if (epoch===run) close();
      return {state:'unknown',generation,...dot?{dot:'unknown'}:{},...dotIssue?{dotIssue}:{}};
    } finally { sampling=false; }
  }
  return {sample,close};
}
