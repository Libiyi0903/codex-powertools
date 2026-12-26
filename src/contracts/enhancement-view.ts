import type { ExtensionFlags, ExportTurn } from './enhancements.ts';
import type { TaskView } from '../backend/task-center/types.ts';

export type ChatRequest = { seq: number; kind: 'list'|'read'|'facts'; snapshot?: string; keys?: string[] };
export type ChatReply = { seq: number; snapshot?: string; keys?: string[]; turns?: ExportTurn[]; complete?: true; facts?: import('../backend/session-handoff/content.ts').ProjectFacts };
export type EnhancementView = {
  version: 1;
  flags: ExtensionFlags;
  verified: boolean;
  chat?: ChatReply;
  tasks?: TaskView;
  attention?: number;
  locateFailed?: boolean;
  waits?: {count:number; durationMs:number};
};
