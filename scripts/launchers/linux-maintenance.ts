import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopPipe } from '../desktop-pipe.ts';
import type { Summary } from '../../src/backend/session/session-binding-controller.ts';
import { UpdateCenter, recover } from '../../src/backend/maintenance/center.ts';
import { isClientVersion } from '../../src/backend/maintenance/compatibility.ts';
import { identify, isVersion, type Transport } from '../../src/backend/maintenance/feed.ts';
import type { MaintenanceEvent } from '../../src/backend/maintenance/idle-update.ts';
import { releases } from '../../src/backend/maintenance/local-release-store.ts';
import { readPreferences, revokeAuthorization } from '../../src/backend/maintenance/preferences.ts';
import { atomic, finish, locked, readState, transitionValid, verifiedRoot, type State, type Transition } from '../../src/backend/maintenance/state.ts';
import { linuxLocalPath } from '../cli/linux-paths.ts';
import { handoverActivity, settingsActivity } from './linux-session-pages.ts';

type Release = {entry:URL; hash:string};
export type MaintenanceLog = MaintenanceEvent|'updated'|'rolled-back'|'cancelled';
export type LinuxInstallation = {
  state:string; host:string; version:string; clientVersion?:string;
  paired:boolean; transport?:Transport;
};

// dpkg's three numeric fields use a zero revision when none is declared.
// Never guess a version from Electron's Chromium user agent.
export function ubuntuVersion(value?:string) {
  if (!value || !/^\d+\.\d+\.\d+(?:[.-]\d+)?$/.test(value)) return;
  const normalized=value.includes('-')?value.replace('-','.'):value.split('.').length===3?value+'.0':value;
  return isClientVersion(normalized)?normalized:undefined;
}

async function installed(root:string, s:State, key:string) {
  const builds=releases(await verifiedRoot(root,s,key));
  const next=await builds.initial(true);
  const hash=await builds.fingerprint();
  if (!next.request?.startsWith(hash+'-') || next.pending && !next.pending.valid()) throw Error('Invalid release');
  return {entry:next.entry,hash};
}

export async function linuxMaintenance(pipe:DesktopPipe, installation:LinuxInstallation,
    report:(event:MaintenanceLog)=>void) {
  const {state,host,version,paired,transport}=installation;
  const root=join(state,'maintenance');
  if (!/^[a-f0-9]{64}$/.test(host) || !isVersion(version)) throw Error('Invalid snapshot');
  if (process.platform==='linux' && linuxLocalPath(state,false,true)!==state) throw Error('Invalid state');
  for (const dir of [state,root,join(root,'.runtime'),join(root,'.runtime','powertools'),join(root,'.runtime','desktop-host')]) {
    if (dir!==state) await mkdir(dir,{mode:0o700}).catch(e=>{if (e.code!=='EEXIST') throw e;});
    const st=await lstat(dir);
    if (!st.isDirectory() || process.platform==='linux' && (st.uid!==process.getuid!() || st.mode&0o077))
      throw Error('Invalid state directory');
  }
  const run=randomUUID();
  await locked(root,async s=>{
    if (s.ubuntu?.host===host) {
      if (s.ubuntu.paired!==paired || s.ubuntu.version!==version) throw Error('Invalid installation');
      return;
    }
    // An explicit --update of the original icon must take precedence over
    // an older choice. Keep the user's channel but do not carry consent
    // across a different launcher or pairing.
    if (s.ubuntu) await revokeAuthorization(root);
    s.ubuntu={host,version,paired};
    s.components=['desktop'];
    s.active='source';
    delete s.previous;
    delete s.pending;
    delete s.failure;
  });
  await recover(root,run);
  const targets=new Set<string>();
  const activity=handoverActivity(pipe,targets,()=>{});
  const center=new UpdateCenter(root,transport,{
    ubuntu:{host,report},run,signal:pipe.signal,clientVersion:ubuntuVersion(installation.clientVersion),
    activity,probe:()=>settingsActivity(pipe,new Set(targets)),
  });
  const receipt=join(root,'.runtime','desktop-host','state.json');
  let heartbeat=0;
  async function beat(phase:'connected'|'stopped') {
    const now=Date.now();
    if (phase==='connected' && now>=heartbeat && now-heartbeat<10000) return;
    await atomic(receipt,JSON.stringify({run,phase,heartbeat:now}));
    heartbeat=now;
  }
  async function restore() {
    await locked(root, async s=>{
      if (s.ubuntu?.host!==host || s.active==='source') return;
      if (readPreferences(root).value.autoInstallUpdates) await revokeAuthorization(root);
      s.active='source';
      delete s.pending;
      s.failure='Ubuntu 发行包未通过验证，已恢复原图标安装的版本。';
    });
    report('rolled-back');
  }
  async function cancel(t:Transition, failed=false) {
    if (failed && t.automatic) await center.desktop!.failure();
    await finish(root,t,failed?false:'cancelled');
    center.desktop!.reset();
    report(failed?'rolled-back':'cancelled');
  }
  report('ready');
  return {
    center, restore,
    get source() { return readState(root).active==='source'; },
    get pending() { return readState(root).pending; },
    async initial(source:Release) {
      const s=readState(root);
      if (s.active==='source') return source;
      try {
        if (center.blocked(s.packages[s.active]!.info)) throw Error('Incompatible');
        return await installed(root,s,s.active);
      } catch { await restore(); return source; }
    },
    async tick(summary:Summary, mounted:Set<string>) {
      const {windows,settingsOnly,counts,split}=summary;
      const stable=windows>0 && mounted.size===windows;
      if (!stable || targets.size!==mounted.size || [...targets].some(id=>!mounted.has(id))) {
        activity.close();
        targets.clear();
        if (stable) for (const id of mounted) targets.add(id);
      }
      center.synced(windows,settingsOnly,counts.reconnecting||split?.reconnecting,counts.switching||split?.switching);
      await beat('connected');
      const t=readState(root).pending;
      if (t && (t.run!==run || t.until<=Date.now() || settingsOnly!==undefined ||
          t.automatic && (!stable || !center.desktop!.valid(t)))) await cancel(t);
      if (stable && settingsOnly===undefined) void center.pulse();
    },
    async candidate(source:()=>Promise<Release>) {
      const s=readState(root), t=s.pending;
      if (!t) return;
      const prefs=readPreferences(root).value;
      const valid=()=>{
        const p=readPreferences(root).value;
        return !pipe.signal.aborted && t.run===run && transitionValid(root,t) && p.enabled &&
          p.revision===prefs.revision && (!t.automatic || center.desktop!.valid(t));
      };
      if (!valid()) { await cancel(t); return; }
      const info=s.packages[t.target]?.info;
      try {
        if (info && center.blocked(info)) throw Error('Incompatible');
        const next=t.target==='source'?await source():await installed(root,s,t.target);
        return {
          ...next, valid,
          async verify() { if (t.automatic) await center.desktop!.verify(t); },
          async accept(alive:()=>boolean=()=>true) {
            if (info && identify(readState(root).packages[t.target]!.info)!==identify(info)) throw Error('Changed');
            await finish(root,t,true,()=>center.desktop!.verify(t),()=>alive()&&valid());
            center.desktop!.reset();
            report('updated');
          },
          async reject() { await cancel(t,true); },
          async defer() { if (t.automatic || !valid()) await cancel(t); },
        };
      } catch { await cancel(t,true); }
    },
    async close() {
      await center.close();
      activity.close();
      await beat('stopped');
    },
  };
}
