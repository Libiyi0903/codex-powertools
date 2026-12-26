import type { ExportTurn, ExtensionFlags } from '../../contracts/enhancements.ts';
import { createHandoffContent } from './content.ts';
import type { Privacy, ProjectFacts } from './content.ts';
import { listVisibleTurns } from './host.ts';
import type { HandoffHost, History, Receipt, Request, Route, Source, Stage, Target } from './host.ts';

export type HandoffFlags = Pick<ExtensionFlags, 'exportChat' | 'handoff'> & { enabled: boolean };
export type Mode = 'handoff' | 'exportChat';
export type HandoffSession = ReturnType<typeof createSessionHandoff>;
export type Output = (text: string, signal: AbortSignal) => Promise<'done' | 'cancelled'>;
type Sheet = {
  policy: Privacy; text: string; revision: number; reviewed: boolean; removed: string[]; status: string;
};

// A fresh instance belongs to exactly one verified pane. Mounting does not fetch any text.
// The optional host is absent in the manual-only UI. Never reuse an instance after invalidate().
export function createSessionHandoff(host?: HandoffHost,
  initial: HandoffFlags = { enabled: true, exportChat: true, handoff: true }) {
  const content = createHandoffContent();
  const bound = host?.current();
  const origin = bound && { ...bound };
  const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
  const valid = (s?: Source | null) => !!s && s.version === 1 && Number.isSafeInteger(s.generation) &&
    s.generation >= 0 && [s.scope, s.window, s.pane, s.project, s.thread].every(nonempty);
  const matches = (s?: Source | null) => !!origin && valid(s) && s!.scope === origin.scope &&
    s!.generation === origin.generation && s!.window === origin.window && s!.pane === origin.pane &&
    s!.thread === origin.thread && s!.project === origin.project;
  const granted = host?.capabilities;
  const atomic = !!host?.claim && !!host.settle;
  const historyAvailable = !!(granted?.history === true && host?.list && host.read);
  const generation = !!(atomic && granted?.generate === true && host?.input && host.generate && host.final);
  const canWait = !!(generation && granted?.wait === true && host?.wait);
  const prefill = !!(atomic && granted?.prefill === true && host?.destination && host.create && host.inspect && host.fill);
  const execution = !!(prefill && granted?.send === true && host?.send);

  let sequence = 0;
  const empty = (purpose: 'project' | 'markdown'): Sheet => ({
    policy: { purpose }, text: '', revision: ++sequence, removed: [], reviewed: false, status: '',
  });
  let flags = { ...initial };
  let closed = flags.enabled !== true || (flags.handoff !== true && flags.exportChat !== true) ||
    (!!host && !valid(origin));
  let mode: Mode = flags.handoff ? 'handoff' : 'exportChat';
  let handoff = empty('project'), chat = empty('markdown');
  let index: History | undefined, manual: ExportTurn[] = [], selected: number[] = [];
  const project: Partial<Record<Mode, ProjectFacts>> = {};
  let extra = '', prompt = '';
  let waiting: string | undefined, unreadable: { request: Request; turn: string } | undefined;
  type Approval = { route: Route; request: Request; token: number };
  let destination: Approval | undefined, target: Target | undefined, targetVersion = 0;
  let sourceLocked = false, targetLocked = false, created = false, filled = false;
  let active: AbortController | undefined, pending: Stage | undefined;
  const observers = new Set<() => void>();
  let detach: (() => void) | undefined;
  const notify = () => { for (const observer of observers) observer(); };
  const sheet = () => mode === 'handoff' ? handoff : chat;
  const count = () => index?.keys.length ?? manual.length;
  function clearHandoff() {
    handoff = empty('project');
    delete project.handoff;
    extra = prompt = '';
    waiting = unreadable = destination = target = undefined;
    sourceLocked = targetLocked = created = filled = false;
    targetVersion = 0;
  }
  function clearChat() {
    chat = empty('markdown');
    delete project.exportChat;
    manual = [];
    index = undefined;
    selected = [];
  }
  function invalidate() {
    closed = true;
    active?.abort();
    active = pending = undefined;
    clearHandoff();
    clearChat();
    detach?.();
    detach = undefined;
    notify();
    observers.clear();
  }
  function live() {
    if (closed) return false;
    try { if (!host || matches(host.current())) return true; } catch { /* fail closed */ }
    invalidate();
    return false;
  }
  if (!closed && host) detach = host.onInvalidate(invalidate);
  function allowed(section = mode) {
    return live() && flags[section] === true && section === mode && !active;
  }

  function state() {
    const ready = live();
    const current = sheet();
    return {
      closed: !ready, mode, flags: { ...flags }, busy: !!active, pending,
      ...current, removed: [...current.removed], policy: { ...current.policy },
      count: count(), manual: !index, selected: [...selected],
      extra, prompt, waiting: !!waiting, unreadable: !!unreadable,
      canList: historyAvailable, canGenerate: generation && !sourceLocked,
      canPrefill: prefill && !targetLocked && !filled && (!created || targetVersion === handoff.revision),
      canExecute: execution && !targetLocked && (!created || targetVersion === handoff.revision),
      created, filled, sourceLocked, targetLocked,
      confirm: destination && {
        token: destination.token,
        workspace: content.sanitize(destination.route.workspaceLabel, { purpose: 'project' }).text,
        project: content.sanitize(destination.route.projectLabel, { purpose: 'project' }).text,
        text: handoff.text, revision: handoff.revision,
      },
    };
  }
  function subscribe(handler: () => void) {
    if (!closed) observers.add(handler);
    return () => { observers.delete(handler); };
  }
  function configure(next: HandoffFlags) {
    if (!live()) return;
    if (next.enabled !== true || (next.exportChat !== true && next.handoff !== true)) return invalidate();
    flags = { ...next };
    if (!flags[mode]) {
      active?.abort();
      active = pending = undefined;
      mode = flags.handoff ? 'handoff' : 'exportChat';
    }
    if (!flags.handoff) clearHandoff();
    if (!flags.exportChat) clearChat();
    notify();
  }
  function switchTo(section: Mode) {
    if (!allowed() || !flags[section]) return;
    destination = waiting = undefined;
    prompt = '';
    mode = section;
    notify();
  }
  function preview(value: string, status = '') {
    const current = sheet();
    const result = content.sanitize(value, current.policy, project[mode]);
    current.text = result.text;
    current.removed = result.removed;
    current.status = status;
    current.revision = ++sequence;
    current.reviewed = false;
    destination = undefined;
  }
  // Invalidate an approval on the very first keystroke. Keep the live editor and IME intact
  // until explicit recheck, even when the user switches purpose before finishing the edit.
  function stageEdit(value: string) {
    if (!allowed()) return;
    if (mode === 'handoff') {
      waiting = unreadable = undefined;
      prompt = '';
    }
    preview(value);
  }
  function edit(value: string) {
    if (!allowed()) return;
    stageEdit(value);
    notify();
  }
  function purpose(policy: Privacy) {
    if (!allowed()) return;
    const current = sheet(), alreadyHidden = current.removed;
    current.policy = { ...policy };
    // Never restore removed text from an unedited original on a policy change.
    preview(current.text, '已按新用途复查。已隐藏或删除的内容不会自动恢复。');
    current.removed = [...new Set([...alreadyHidden, ...current.removed])];
    if (mode === 'handoff') {
      unreadable = undefined;
      extra = content.sanitize(extra, policy, project[mode]).text;
      prompt = '';
      waiting = undefined;
    }
    notify();
  }
  function review(revision: number, checked: boolean) {
    if (!allowed() || revision !== sheet().revision) return;
    destination = undefined;
    const current = sheet();
    if (!nonempty(current.text) || content.sanitize(current.text, current.policy, project[mode]).text !== current.text)
      preview(current.text, '请复核更新后的内容。');
    else current.reviewed = checked === true;
    notify();
  }
  function approved(revision: number) {
    const current = sheet();
    return allowed() && current.reviewed && current.revision === revision && nonempty(current.text) &&
      content.sanitize(current.text, current.policy, project[mode]).text === current.text;
  }
  async function run(work: (signal: AbortSignal) => Promise<void>, failure: string) {
    const controller = new AbortController();
    active = controller;
    sheet().status = '';
    notify();
    try {
      if (!controller.signal.aborted && live()) await work(controller.signal);
    } catch {
      if (live() && active === controller) sheet().status = failure;
    } finally {
      if (active === controller) {
        pending = active = undefined;
        notify();
      }
    }
  }
  function cancel() {
    if (!live()) return;
    const step = pending;
    active?.abort();
    active = pending = undefined;
    destination = waiting = undefined;
    prompt = '';
    if (step === 'generate') sourceLocked = true;
    if (step && step !== 'generate') targetLocked = true;
    sheet().status = step === 'send' ? '发送结果待核对。不会重发。' :
      step ? '已停止后续操作，请核对已提交的步骤。' : '已取消。';
    notify();
  }
  async function output(revision: number, kind: 'copy' | 'save' | 'instruction', write: Output) {
    if (kind === 'instruction' ? !allowed('handoff') || !prompt || revision !== handoff.revision :
        !approved(revision) || (kind === 'save' && mode !== 'exportChat')) return;
    const value = kind === 'instruction' ? prompt : sheet().text;
    await run(async signal => {
      const result = await write(value, signal);
      if (live() && !signal.aborted) sheet().status = result === 'done' ?
        kind === 'save' ? '已保存。' : '已复制。' : '已取消。';
    }, '操作未完成，请检查权限或手动选择预览文字。');
  }

  function request(signal: AbortSignal, previous?: Request): Request {
    if (!origin || signal.aborted || !live()) throw Error('invalid binding');
    const operation = previous?.operation ?? Array.from(crypto.getRandomValues(new Uint32Array(4)),
      value => value.toString(16).padStart(8, '0')).join('');
    return Object.freeze({ source: Object.freeze({ ...origin }), operation,
      revision: previous?.revision ?? sheet().revision, signal });
  }
  function check(req: Request) {
    if (!live() || req.signal.aborted || active?.signal !== req.signal || !matches(req.source) ||
        req.revision !== sheet().revision) throw Error('stale request');
  }
  async function verify<T extends Receipt>(req: Request, call: () => Promise<T>) {
    check(req);
    const reply = await call();
    check(req);
    if (!matches(reply.source) || reply.operation !== req.operation || reply.revision !== req.revision)
      throw Error('unmatched receipt');
    return reply;
  }
  function claim(req: Request, stage: Stage) {
    check(req);
    if (host!.claim!(req, stage) !== true) throw Error('operation locked');
    check(req);
    pending = stage;
  }
  function settle(req: Request, result: 'done' | 'none' | 'unknown') {
    check(req);
    if (!pending) throw Error('no pending step');
    host!.settle!(req, pending, result);
    check(req);
    pending = undefined;
  }
  async function projectFacts(req: Request) {
    delete project[mode];
    if (!host?.facts) return;
    const reply = await verify(req, () => host.facts!(req));
    check(req);
    if (reply.facts?.checkedAt) project[mode] = { ...reply.facts };
  }

  async function list() {
    if (!allowed('exportChat') || !historyAvailable) return;
    preview('');
    index = undefined;
    selected = [];
    await run(async signal => {
      const req = request(signal);
      const history = await listVisibleTurns(cursor => verify(req, () => host!.list!(req, cursor)));
      if (signal.aborted || !live()) return;
      index = history;
      manual = [];
      selected = history.keys.map((_, i) => i + 1);
      if (!selected.length) chat.status = '没有可见轮次。';
    }, '无法确认完整历史或当前版本，请重新读取或手动导入。');
  }
  function addTurn(user: string, assistant: string) {
    if (!allowed('exportChat') || (!user.trim() && !assistant.trim())) return;
    if (index) { selected = []; index = undefined; }
    manual.push({ key: String(manual.length + 1), user, assistant });
    selected.push(manual.length);
    preview('');
    notify();
  }
  function select(positions: number[]) {
    if (!allowed('exportChat') || positions.some(p => !Number.isSafeInteger(p) || p < 1 || p > count())) return;
    selected = Array.from(new Set(positions)).sort((a, b) => a - b);
    preview('');
    notify();
  }
  async function exportMarkdown() {
    if (!allowed('exportChat') || !selected.length) return;
    preview('');
    await run(async signal => {
      const history = index;
      let turns: ExportTurn[];
      if (history) {
        const req = request(signal);
        await projectFacts(req);
        const keys = selected.map(p => history.keys[p - 1]!);
        const data = await verify(req, () => host!.read!(req, history.snapshot, [...keys]));
        const unique = new Map(data.turns.map(turn => [turn.key, turn]));
        if (data.visibleFinalOnly !== true || data.complete !== true || data.snapshot !== history.snapshot ||
            unique.size !== keys.length ||
            data.turns.length !== keys.length || keys.some(key => !unique.has(key))) throw Error('changed selection');
        turns = keys.map(key => unique.get(key)!);
      } else turns = selected.map(p => manual[p - 1]!);
      if (live() && !signal.aborted) preview(content.markdown(turns, selected));
    }, '选区或版本无法核实，请重新读取。未导出任何内容。');
  }

  function requirements(value: string) {
    if (!allowed('handoff')) return;
    const safe = content.sanitize(value, handoff.policy, project[mode]);
    extra = safe.text;
    waiting = destination = undefined;
    prompt = '';
    handoff.status = safe.removed.length ? '补充要求已脱敏，请复核后再生成。' : '';
    notify();
  }
  function showInstruction() {
    if (!allowed('handoff')) return;
    prompt = content.sanitize(content.instruction(extra), handoff.policy, project[mode]).text;
    destination = undefined;
    notify();
  }
  function importDraft(value: string) {
    if (!allowed('handoff') || !value.trim()) return;
    waiting = unreadable = undefined;
    prompt = '';
    preview(content.draft(value, project[mode]));
    notify();
  }

  async function readFinal(req: Request, turn: string) {
    const reply = await verify(req, () => host!.final!(req, turn));
    check(req);
    if (reply.turn !== turn) throw Error('wrong turn');
    if (reply.state === 'unreadable') {
      // The host attests completion. Only re-read this exact turn and operation.
      unreadable = { request: req, turn };
      handoff.status = '生成已结束，暂时无法读取。可重读同一轮。';
      return;
    }
    if (reply.state === 'failed') {
      settle(req, 'none');
      sourceLocked = false;
      handoff.status = '生成失败。重新生成会增加一轮，可能再次消耗额度。';
      return;
    }
    if (reply.state !== 'completed' || reply.complete !== true || !nonempty(reply.final)) throw Error('unknown reply');
    settle(req, 'done');
    sourceLocked = false;
    preview(content.draft(reply.final, project[mode]), '请复核原会话整理的内容和项目现场。');
  }
  const uncertain = '请先核对原会话。结果不明，不会补发。';
  async function reread() {
    if (!allowed('handoff') || !unreadable || unreadable.request.revision !== handoff.revision) return;
    const previous = unreadable;
    unreadable = undefined;
    await run(async signal => {
      pending = 'generate';
      await readFinal(request(signal, previous.request), previous.turn);
    }, uncertain);
  }
  async function generate(afterCurrent = false) {
    if (!allowed('handoff') || !generation || sourceLocked || (afterCurrent && (!canWait || !waiting))) return;
    const expected = afterCurrent ? waiting : undefined;
    waiting = destination = undefined;
    prompt = '';
    await run(async signal => {
      const req = request(signal);
      if (expected) {
        handoff.status = '等待原轮正常结束…';
        notify();
        const result = await verify(req, () => host!.wait!(req, expected));
        if (result.turn !== expected || result.outcome !== 'completed') {
          handoff.status = '原轮未正常结束，已取消等待。';
          return;
        }
      }
      const input = await verify(req, () => host!.input!(req));
      check(req);
      if (!nonempty(input.lastTurn) || (expected && expected !== input.lastTurn) ||
          input.typing !== false || input.hasDraft !== false || input.attachments !== 0 || input.queued !== 0) {
        handoff.status = '请先核对原轮、草稿、附件和队列。未请求生成。';
        return;
      }
      if (input.state === 'busy' && !expected && canWait) {
        waiting = input.lastTurn;
        handoff.status = '原轮仍在运行。可选择结束后生成。';
        return;
      }
      if (input.state !== 'idle') {
        handoff.status = '无法确认原会话空闲，未请求生成。';
        return;
      }
      await projectFacts(req);
      const instruction = content.sanitize(content.instruction(extra), handoff.policy, project[mode]).text;
      claim(req, 'generate');
      sourceLocked = true;
      handoff.status = '正在原会话生成交接稿…';
      notify();
      const accepted = await verify(req, () => host!.generate!(req, input.lastTurn, instruction));
      if (accepted.state === 'failed') {
        settle(req, 'none');
        sourceLocked = false;
        handoff.status = '生成失败。重新生成可能再次消耗额度。';
        return;
      }
      if (accepted.state !== 'accepted' || !nonempty(accepted.turn) || accepted.turn === input.lastTurn)
        throw Error('unconfirmed generation');
      await readFinal(req, accepted.turn);
    }, uncertain);
  }

  function validRoute(route: Route) {
    return route.scope === origin?.scope && route.project === origin?.project && route.generation === origin?.generation &&
      [route.window, route.pane, route.route, route.workspaceLabel, route.projectLabel].every(nonempty);
  }
  function sameRoute(a: Route, b: Route) {
    return validRoute(a) && validRoute(b) && a.route === b.route && a.window === b.window && a.pane === b.pane &&
      a.workspaceLabel === b.workspaceLabel && a.projectLabel === b.projectLabel;
  }
  function sameTarget(a: Target, b: Target) {
    return sameRoute(a, b) && nonempty(a.draft) && a.draft === b.draft && a.thread === b.thread;
  }
  async function resolve(req: Request) {
    const { route } = await verify(req, () => host!.destination!(req));
    if (!validRoute(route) || (target && !sameRoute(target, route))) throw Error('unverified destination');
    return Object.freeze({ ...route });
  }
  async function inspect(req: Request, to: Target, expected: string) {
    const data = await verify(req, () => host!.inspect!(req, to, expected));
    if (!sameTarget(to, data.target) || data.idle !== true || !nonempty(data.stamp) || data.exact !== true ||
        data.typing !== false || data.attachments !== 0 || data.queued !== 0) throw Error('draft changed');
    return data.stamp;
  }
  const fallback = '无法核实目标或草稿，已停止。请在预览中复制。';
  async function ask(revision: number) {
    if (mode !== 'handoff' || !approved(revision) || !state().canExecute || destination) return;
    await run(async signal => {
      const req = request(signal);
      const route = await resolve(req);
      check(req);
      destination = { request: req, route, token: ++sequence };
    }, fallback);
  }

  async function deliver(revision: number, confirmed?: Approval) {
    const expected = handoff.text;
    await run(async signal => {
      const req = request(signal, confirmed?.request);
      const route = await resolve(req);
      check(req);
      if (confirmed && !sameRoute(confirmed.route, route)) {
        handoff.status = '目标已变更，确认已失效。请重新核对。';
        return;
      }
      if (!target) {
        claim(req, 'create');
        targetLocked = true;
        const reply = await verify(req, () => host!.create!(req, route));
        if (reply.state === 'none') {
          settle(req, 'none');
          targetLocked = false;
          handoff.status = '新建失败，已确认未创建。已保留预览。';
          return;
        }
        if (reply.state !== 'created' || !sameRoute(route, reply.target) || !nonempty(reply.target.draft) ||
            reply.target.draft === origin!.thread || (reply.target.thread !== undefined &&
              (!nonempty(reply.target.thread) || reply.target.thread === origin!.thread))) throw Error('new target unknown');
        settle(req, 'done');
        target = Object.freeze({ ...reply.target });
        targetVersion = revision;
        created = true;
      }
      const to = target;
      targetLocked = true;
      if (!filled) {
        const stamp = await inspect(req, to, '');
        claim(req, 'fill');
        const result = await verify(req, () => host!.fill!(req, to, stamp, expected));
        if (!sameTarget(to, result.target)) throw Error('wrong draft');
        if (result.state === 'none') {
          await inspect(req, to, '');
          settle(req, 'none');
          targetLocked = false;
          handoff.status = '已创建，未填入。可重试填入同一空草稿。';
          return;
        }
        if (result.state !== 'written') throw Error('unknown fill');
        await inspect(req, to, expected);
        settle(req, 'done');
        filled = true;
      }
      if (!confirmed) {
        if (signal.aborted || !live()) return;
        targetLocked = false;
        handoff.status = '已预填，未发送。';
        return;
      }
      const stamp = await inspect(req, to, expected);
      if (signal.aborted || !live() || revision !== handoff.revision || expected !== handoff.text ||
          !handoff.reviewed || content.sanitize(expected, handoff.policy, project[mode]).text !== expected) return;
      claim(req, 'send');
      handoff.status = '正在核对发送回执，请勿重复发送。';
      notify();
      // Lock before invoking the adapter. A throw, disconnect or mismatched receipt is not a retry signal.
      try {
        const result = await verify(req, () => host!.send!(req, to, stamp, expected));
        if (!sameTarget(to, result.target)) throw Error('wrong target');
        if (result.state === 'none') {
          settle(req, 'none');
          handoff.status = '已确认未发送，请核对目标草稿。不会自动重发。';
        } else if (result.state === 'started' && result.matched === true && nonempty(result.thread) &&
            result.thread !== origin!.thread && (!to.thread || to.thread === result.thread) && nonempty(result.turn)) {
          settle(req, 'done');
          handoff.status = '已开始。';
        } else throw Error('unknown send');
      } catch {
        if (!signal.aborted && live()) {
          handoff.status = '发送结果待核对。不会重发。';
          settle(req, 'unknown');
        }
      }
    }, fallback);
  }
  async function prefillOnly(revision: number) {
    if (mode !== 'handoff' || !approved(revision) || !state().canPrefill || destination) return;
    await deliver(revision);
  }
  async function confirm(revision: number, token: number) {
    if (mode !== 'handoff' || !approved(revision) || !state().canExecute || !destination || destination.token !== token) return;
    const approvedRoute = destination;
    destination = undefined;
    await deliver(revision, approvedRoute);
  }

  return { state, subscribe, configure, invalidate, cancel, switchTo, purpose, stageEdit, edit, review, output,
    list, addTurn, select, exportMarkdown, requirements, showInstruction, importDraft, generate, reread,
    ask, confirm, prefillOnly };
}

// No dynamic data or host handles are embedded. Inject the factory and mount function as code,
// then create a controller inside the isolated world using the adapter bound to that pane.
export function sessionHandoffFactorySource() {
  return '(() => {\n' + [createHandoffContent, listVisibleTurns, createSessionHandoff]
    .map(fn => fn.toString()).join('\n') + '\nreturn createSessionHandoff;\n})()';
}
