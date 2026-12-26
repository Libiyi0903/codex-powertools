// Host-only data uses opaque, per-binding keys. Never send identifiers to the renderer.
export type ExtensionScope = { version: 1; scope: string; generation: number; now: number };
export type TaskSample = {
  key: string; source: 'local'|'dot'; parent?: string; title?: string; project?: string;
  state: 'running'|'approval'|'input'|'tool'|'child'|'blocked'|'completed'|'failed'|'interrupted'|'unknown';
  started?: number; ended?: number; observed: number; progress?: number; since?: number;
  connected: boolean; completeSignals: boolean; canLocate: boolean;
  tokens?: number; responses?: number; plan?: { done: number; total: number };
};
export type ExportTurn = { key: string; user: string; assistant: string; attachments?: string[] };
export type ExtensionAction = `pt:ext:${keyof ExtensionFlags}:${0|1}:${number}:${number}`;
export type ExtensionSettings = { revision: number; flags: ExtensionFlags; error?: string };
export type ExtensionFlags = {
  tasks: boolean; waiting: boolean; sidebar: boolean; exportChat: boolean; handoff: boolean;
};
