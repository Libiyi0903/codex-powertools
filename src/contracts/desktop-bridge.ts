import type { PersonalPreview } from './personal-reset.ts';
import type { MetricsView } from './metrics.ts';
import type { DesktopQuota, QuotaOwner, QuotaView } from './quota.ts';
import type { CachedUsage, CacheWait } from './desktop-usage-cache.ts';
import type { GitAction, GitView } from './git.ts';
import type { DashboardAction, DashboardView } from './dashboard.ts';
import type { RadarView } from './reset-radar.ts';
import type { TaskReading } from './desktop-task.ts';
import type { MaintenanceAction, MaintenanceView, UpdateNotice } from './maintenance.ts';

export type ComposerReading = {
  state: 'identified' | 'no-composer' | 'dot-composer' | 'ambiguous-composer' | 'no-thread' | 'ambiguous-thread' | 'unsupported-id';
  // Stable for the lifetime of a pane. Revisions are unique across this document,
  // so a late frame or Git action can never target a newly created composer.
  paneId?: number;
  revision: number;
  threadId: string | null;
  pending?: { threadId: string; turnId: string };
  desktopTask?: TaskReading;
  gitAction?: GitAction;
  chatRequest?: import('./enhancement-view.ts').ChatRequest;
};
export type Reading = ComposerReading & {
  // The first composer stays at the top level. Account and dashboard state
  // are sampled once per document, regardless of the number of panes.
  panes?: ComposerReading[];
  taskTarget?: string;
  extensionTasks?: import('../adapters/desktop/extension-tasks.ts').ExtensionTaskBatch | null;
  refreshQuota?: boolean;
  deferUpdate?: string;
  // Revision of an explicit pause click if settings closed before sampling.
  disableRequest?: number;
  quotaEpoch?: number;
  ownerRevision?: number;
  checkingOwner?: boolean;
  quotaOwner?: QuotaOwner;
  quotaSnapshot?: DesktopQuota;
  usageCache?: CachedUsage;
  cacheOwner?: QuotaOwner;
  cacheSubscribed?: boolean;
  cacheWait?: CacheWait;
  radarRevision?: number;
  radarAvailable?: boolean;
  tracker?: { open: boolean; serial: number; page: 'overview' | 'radar' | 'tasks' | 'settings'; radarRevision?: number;
    workspace?: boolean; usageRevision?: number; localRevision?: number; action?: DashboardAction };
};
export type Presentation = {
  revision: number; threadId: string | null; label: string | null; metrics?: MetricsView; quota?: QuotaView; git?: GitView;
  verifiedTurn?: string;
  enhancements?: import('./enhancement-view.ts').EnhancementView;
  quotaEpoch?: number;
  ownerRevision?: number;
  personalPreview?: PersonalPreview;
  quotaGeneration?: number;
  canMirror?: boolean;
  publicRadar?: RadarView;
  updateNotice?: UpdateNotice | null;
  tracker?: DashboardView & { serial: number };
};
export type RenderResult = {
  accepted: boolean; visible: boolean; mirrored?: boolean; cacheShown?: boolean;
  readings?: { context: boolean; speed: boolean };
};

export type SettingsReceipt = { available: boolean; action?: MaintenanceAction };
export type Page = {
  settingsOnly?: (only: boolean, view?: MaintenanceView) => Promise<SettingsReceipt>;
  sample: () => Promise<Reading>;
  focusTask?: (threadId: string, revision: number, epoch: number, ownerRevision: number) => Promise<boolean>;
  taskStatus?: (threadId: string, revision: number) => Promise<TaskReading | null>;
  validGit?: (threadId: string, revision: number, seq: number, taskEpoch?: number, historyVerified?: boolean) => Promise<boolean>;
  present: (next: Presentation) => Promise<RenderResult>;
  dispose: () => Promise<void>;
};
export type Desktop = {
  list: () => Promise<string[]>;
  attach: (id: string, settingsOnly?: boolean) => Promise<Page>;
};
