import type { Task, TaskReading } from '../../contracts/desktop-task.ts';

// 只保留当前绑定的本地线程状态。页面控件不参与判定。
export function watchDesktopTask(notify: () => void) {
  let threadId: string | null = null;
  let revision = -1;
  let epoch = 0;
  let task: Task = 'unknown';
  let activeTurn: string | undefined;
  let historyTurn: string | null | undefined;
  let bindingTime = 0;
  let changedByNotification = false;
  let disconnected = false;
  const status = (value: unknown): Task => value === 'active' ? 'busy' : value === 'idle' ? 'idle' : 'unknown';

  function change(next: Task, candidate?: string | null) {
    if (next !== 'busy') activeTurn = undefined;
    if (task === next && historyTurn === candidate) return;
    task = next;
    historyTurn = candidate;
    epoch++;
    notify();
  }

  function receive(event: MessageEvent) {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.hostId !== 'local') return;
    if (data.type === 'codex-app-server-connection-changed' || data.type === 'codex-app-server-initialized' ||
        data.type === 'codex-app-server-fatal-error') {
      if (data.isSnapshot === true && (data.state === 'connected' || data.type === 'codex-app-server-initialized')) return;
      disconnected = data.type === 'codex-app-server-fatal-error' ||
        (data.type === 'codex-app-server-connection-changed' && data.state !== 'connected');
      changedByNotification = false;
      bindingTime = Date.now();
      change('unknown');
      return;
    }
    if (!threadId || disconnected || (typeof data.receivedAtMs === 'number' && data.receivedAtMs < bindingTime)) return;

    if (data.type === 'mcp-notification' && data.params?.threadId === threadId) {
      if (data.method === 'thread/status/changed') {
        changedByNotification = true;
        change(status(data.params?.status?.type));
      } else if (data.method === 'turn/started' || data.method === 'turn/completed' || data.method === 'thread/closed') {
        changedByNotification = true;
        const turn = data.params.turn;
        const id = typeof turn?.id === 'string' && turn.id ? turn.id : undefined;
        if (data.method === 'turn/started') {
          activeTurn = id;
          change('busy');
        } else if (data.method === 'thread/closed') {
          change('unknown');
        } else if (task !== 'idle' && (!activeTurn || activeTurn === id)) {
          // A late completion must never clear a newer turn or grant idle by itself.
          if (!id || activeTurn === id || historyTurn === null || historyTurn === id) {
            change('unknown', turn?.status === 'completed' ? id : undefined);
          }
        }
      }
      return;
    }

    if (data.type !== 'mcp-response' || changedByNotification ||
        (data.requestMethod !== 'thread/read' && data.requestMethod !== 'thread/resume')) return;
    const thread = data.message?.result?.thread;
    if (data.message?.error == null && thread?.id === threadId) change(status(thread.status?.type));
  }

  window.addEventListener('message', receive);
  return {
    bind(id: string | null, version: number) {
      if (threadId === id && revision === version) return;
      revision = version;
      epoch++;
      // The listener stays attached when only the editor DOM was replaced.
      if (threadId === id) return;
      threadId = id;
      bindingTime = Date.now();
      changedByNotification = false;
      activeTurn = undefined;
      historyTurn = id && !disconnected ? null : undefined;
      task = 'unknown';
    },
    read(): TaskReading { return historyTurn === undefined ? { task, epoch } : { task, epoch, historyTurn }; },
    dispose() { window.removeEventListener('message', receive); },
  };
}
