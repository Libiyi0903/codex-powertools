import { createHash, randomUUID } from 'node:crypto';
import type { ExtensionTaskBatch, ExtensionTaskRow } from '../../adapters/desktop/extension-tasks.ts';
import type { ComposerReading } from '../../contracts/desktop-bridge.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { TaskSample } from '../../contracts/enhancements.ts';
import type { Observation } from '../task-center/index.ts';

type Target = {windowKey: string; paneId: number; revision: number; threadId: string; turn?:string};
type Details = readonly {id:string; input:number; output:number}[];
type Usage = {tokens: number; responses: number; details?: Details};
type Row = ExtensionTaskRow & {usage?: Usage; measured?: number; project?: string};
type Sample = Observation;
type Snapshot = {
  scope: string; epoch: string; at: number; rows: Row[];
  targets: Map<string,Target>; proofs: Map<string,number>;
};
const ttl = 30_000;
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const digest = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
const states = new Set(['running','approval','input','tool','child','blocked','completed','failed','interrupted','unknown']);
const ended = (r: Row) => r.state === 'completed' || r.state === 'failed' || r.state === 'interrupted';
const scopeOf = (owner?: QuotaOwner) => owner?.binding && owner.member ? JSON.stringify([owner.binding,owner.member]) : undefined;

// Matching is confined to the host. A task presented to the UI receives a
// separate random handle, never a stable digest or a page/turn identifier.
export function extensionTaskKey(salt: string, source: TaskSample['source'], thread: string, turn?: string) {
  return createHash('sha256').update(salt + ':' + JSON.stringify(['task',source,thread,turn ?? null])).digest('hex');
}

// Accept a host-verified short label only. Do not extract a basename here:
// a URL, account identifier or full path must not become display data.
function projectLabel(value?: string) {
  const label = typeof value === 'string' ? value.trim() : '';
  if (/^[\p{L}\p{M}\p{N}_.+()（）# ·-]{1,96}$/u.test(label) && !/^\.{1,2}$/.test(label) &&
      !/\b[\da-f]{32,}\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(label)) return label;
}

function sanitize(r: ExtensionTaskRow, at: number): Row | undefined {
  if (!r || !digest(r.thread) || (r.source !== 'local' && r.source !== 'dot') ||
      (r.turn !== undefined && !digest(r.turn)) || !states.has(r.state) ||
      !valid(r.observed) || r.observed > at || at - r.observed > (ended(r) ? 600_000 : 60_000)) return;
  const {thread,turn,state,source,observed} = r;
  const row: Row = {thread,turn,state,source,observed,completeSignals: !!turn && r.completeSignals === true};
  for (const field of ['started','ended','since','progress'] as const) {
    const time = r[field];
    if (valid(time) && time <= observed && (field !== 'ended' || ended(r))) row[field] = time;
  }
  if (turn && digest(r.parent) && r.parent !== turn) row.parent = r.parent;
  if (turn && Array.isArray(r.intervals) && r.intervals.length <= 128 && r.intervals.every(
      x => x && valid(x.start) && valid(x.end) && x.start <= x.end && x.end <= observed))
    row.intervals = r.intervals.map(x => ({start:x.start,end:x.end}));
  if (turn && r.plan && valid(r.plan.done) && valid(r.plan.total) && r.plan.done <= r.plan.total && r.plan.total > 0)
    row.plan = {done:r.plan.done,total:r.plan.total};
  return row;
}

export class ExtensionTasks {
  #salt: string;
  #windows = new Map<string,Snapshot>();
  #keys = new Map<string,string>();
  constructor(bindingSalt: string) { this.#salt = bindingSalt; }

  // panes must belong to the verified member. A foreign or incomplete batch
  // invalidates the whole window immediately, even before its next render.
  update(windowKey: string, owner: QuotaOwner | undefined, batch: ExtensionTaskBatch | null | undefined,
      panes: readonly ComposerReading[] = [], now = Date.now(),
      getUsage?: (thread: string, turn: string) => Usage | undefined,
      ownsThread?: (thread: string) => boolean,
      projectFor?: (thread: string) => string | undefined,
      currentTurn?: (thread:string) => string | undefined) {
    const scope = scopeOf(owner);
    const previous = this.#windows.get(windowKey);
    if (!this.#salt || !scope || !valid(now)) return this.remove(windowKey);
    if (batch != null && (scopeOf(batch) !== scope || !valid(batch.at) || batch.at > now ||
        now - batch.at > ttl || typeof batch.epoch !== 'string' || !batch.epoch ||
        !Array.isArray(batch.rows) || batch.rows.length > 256)) return this.remove(windowKey);
    // No main-world batch: the verified composer is evidence for a busy
    // thread only. The empty epoch cannot bridge separate observer leases.
    const epoch = batch?.epoch ?? '', at = batch?.at ?? now;
    const old = previous?.scope === scope && previous.epoch === epoch ? previous : undefined;
    if (old && at < old.at) return;
    if (previous && !old) this.remove(windowKey);
    const current: Snapshot = {scope, epoch, at, rows:[], targets:new Map(),proofs:new Map()};
    // The dashboard can temporarily release a pane. Keep its ownership proof,
    // never its stale focus target, only for a short time in this generation.
    if (old) for (const [id,at] of old.proofs) if (at <= now && now - at <= ttl) current.proofs.set(id,at);
    const active = new Set<string>();
    for (const pane of panes) {
      const threadId = pane.threadId, paneId = pane.paneId ?? 0;
      if (pane.state !== 'identified' || !threadId || !valid(paneId) || !valid(pane.revision)) continue;
      const id = extensionTaskKey(this.#salt,'local',threadId);
      if (batch) {
        current.proofs.set(id,now);
        const turn = currentTurn?.(id);
        if (!currentTurn || turn) current.targets.set(id,{windowKey,paneId,revision:pane.revision,threadId,
          ...(turn ? {turn} : {})});
      }
      if (pane.desktopTask?.task === 'busy') active.add(id);
    }
    for (const record of batch?.rows ?? []) {
      const row = sanitize(record,at);
      if (!row) continue;
      if (row.source === 'local') {
        const usage = row.turn && getUsage?.(row.thread,row.turn);
        if (usage && valid(usage.responses) && usage.responses > 0 && valid(usage.tokens)) {
          row.usage = {tokens:usage.tokens,responses:usage.responses,details:usage.details};
          row.measured = now;
        } else if (row.turn && !current.targets.has(row.thread) && current.proofs.has(row.thread)) {
          // A dashboard swap releases the reader. Do not resurrect its
          // figures on a different turn or extend the original sample TTL.
          const recent = old?.rows.find(r => r.thread === row.thread && r.turn === row.turn);
          if (recent?.measured !== undefined && recent.measured <= now && now - recent.measured <= ttl) {
            row.usage = recent.usage;
            row.measured = recent.measured;
            row.project = recent.project;
          }
        }
        const checked = record.ownerCheckedAt;
        const nativeOwner = valid(checked) && checked <= row.observed && now - checked <= ttl;
        if (!nativeOwner && !row.usage && !current.proofs.has(row.thread) && !ownsThread?.(row.thread)) continue;
        row.project ??= projectLabel(projectFor?.(row.thread));
        if (!ended(row)) active.delete(row.thread);
      }
      current.rows.push(row);
    }
    for (const thread of active) current.rows.push({thread,source:'local',state:'running',
      observed:at,completeSignals:false,project:projectLabel(projectFor?.(thread))});
    this.#windows.set(windowKey,current);
  }

  #collect(owner: QuotaOwner | undefined, now: number) {
    const scope = scopeOf(owner);
    const groups = new Map<string,Row[]>(), targets = new Map<string,Target>();
    if (!scope || !valid(now)) return [];
    for (const [id,win] of this.#windows) {
      if (win.at > now || now - win.at > ttl) { this.remove(id); continue; }
      if (win.scope !== scope) continue;
      for (const [key,target] of win.targets) targets.set(key,target);
      for (const row of win.rows) {
        if (now - row.observed > (ended(row) ? 600_000 : 60_000)) continue;
        const thread = row.source + '/' + row.thread;
        const list = groups.get(thread) ?? [];
        list.push(row);
        groups.set(thread,list);
      }
    }
    const result: {sample:Sample;target?:Target; parent?:string; turn?:string}[] = [];
    const prefix = scope + '/';
    const live = new Set<string>();
    for (const [thread,rows] of groups) {
      // A mirror may only know the thread status. Never attach its counters
      // to a guessed turn or let an older completion close a newer turn.
      const running = rows.filter(r => !ended(r));
      const candidates = running.length ? running : rows;
      const precise = candidates.filter(r => r.turn);
      const row = (precise.length ? precise : candidates).sort((a,b) => b.observed - a.observed)[0]!;
      const conflict = candidates.some(r => r.turn && row.turn && r.turn !== row.turn ||
        (r.state !== row.state && !(r.state === 'running' && !r.turn))) ||
        rows.some(r => r.turn === row.turn && !!r.turn && ended(r) !== ended(row));
      const identity = prefix + thread + '/' + (conflict ? 'unknown' : row.turn ?? 'thread');
      live.add(identity);
      const key = this.#keys.get(identity) ?? randomUUID();
      this.#keys.set(identity,key);
      const candidate = !conflict && row.turn && row.source === 'local' ? targets.get(row.thread) : undefined;
      const target = candidate?.turn && candidate.turn !== row.turn ? undefined : candidate;
      const sample: Sample = {key,source:row.source,observed:row.observed,connected:true,
        state:conflict ? 'unknown' : row.state, completeSignals:!conflict && row.completeSignals, canLocate:!!target};
      if (!conflict) {
        for (const k of ['started','ended','progress','since'] as const) if (row[k] !== undefined) sample[k] = row[k];
        if (row.plan) sample.plan = {...row.plan};
        // The freshest status may come from a window without a local
        // reader. Join data only on the same execution; never sum mirrors.
        const copies = candidates.filter(r => r.turn === row.turn);
        let figures: Usage | undefined, disagree = false;
        const projects = new Set<string>();
        for (const copy of copies) {
          if (copy.measured !== undefined && now - copy.measured > ttl) continue;
          const other = copy.usage;
          if (other) {
            if (figures && (figures.responses !== other.responses || figures.tokens !== other.tokens ||
                figures.details?.length !== other.details?.length || figures.details?.some((r,i) => {
                  const peer = other.details?.[i];
                  return !peer || r.id !== peer.id || r.input !== peer.input || r.output !== peer.output;
                }))) disagree = true;
            figures = other;
          }
          if (copy.project) projects.add(copy.project);
        }
        if (figures && !disagree) {
          sample.tokens = figures.tokens;
          sample.responses = figures.responses;
          if (figures.details) sample.proof = {usage:figures.details};
        }
        if (projects.size === 1) sample.project = projects.values().next().value;
        if (row.intervals?.length) sample.proof = {...sample.proof,
          tools: row.intervals.map((x,i) => ({id:String(i), start:x.start, end:x.end})) };
        if (!row.turn) sample.proof = {relation:'thread-only'};
      }
      const parents = new Set(precise.flatMap(r => r.parent ? [r.parent] : []));
      // A Dot attachment is not evidence that its local mirror is distinct.
      // Until an explicit mapping is available, show the status separately.
      if (conflict || parents.size > 1 || (row.turn && row.source === 'dot'))
        sample.proof = {...sample.proof,relation:'uncertain'};
      result.push({sample,target,turn:conflict ? undefined : row.turn,
        parent:!conflict && parents.size === 1 ? [...parents][0] : undefined});
    }
    for (const id of this.#keys.keys()) if (id.startsWith(prefix) && !live.has(id)) this.#keys.delete(id);
    const byTurn = new Map(result.flatMap(item => item.turn ? [[item.turn,item] as const] : []));
    for (const item of result) {
      const parent = item.parent && byTurn.get(item.parent);
      if (!item.parent) continue;
      if (!parent || parent.sample.source !== item.sample.source) {
        item.sample.proof = {...item.sample.proof,relation:'uncertain'};
        continue;
      }
      const seen = new Set([item]);
      let next: typeof item | undefined = parent;
      while (next && !seen.has(next)) {
        seen.add(next);
        next = next.parent ? byTurn.get(next.parent) : undefined;
      }
      if (!next) item.sample.parent = parent.sample.key;
      else item.sample.proof = {...item.sample.proof,relation:'uncertain'};
    }
    return result;
  }
  samples(owner: QuotaOwner | undefined, now = Date.now()) {
    return this.#collect(owner,now).map(item => item.sample);
  }
  locate(owner: QuotaOwner | undefined, key: string, now = Date.now()) {
    const target = this.#collect(owner,now).find(item => item.sample.key === key)?.target;
    return target && {...target};
  }
  remove(windowKey: string) {
    const scope = this.#windows.get(windowKey)?.scope;
    this.#windows.delete(windowKey);
    if (scope && ![...this.#windows.values()].some(win => win.scope === scope))
      for (const id of this.#keys.keys()) if (id.startsWith(scope + '/')) this.#keys.delete(id);
  }
  clear() {
    this.#windows.clear();
    this.#keys.clear();
  }
}
