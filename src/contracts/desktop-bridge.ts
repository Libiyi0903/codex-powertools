import type { PersonalPreview } from './personal-reset.ts';
import type { MetricsView } from './metrics.ts';
import type { DesktopQuota, QuotaOwner, QuotaView } from './quota.ts';
import type { CachedUsage, CacheWait } from './desktop-usage-cache.ts';
import type { GitAction, GitView } from './git.ts';
import type { DashboardAction, DashboardView } from './dashboard.ts';
import type { RadarView } from './reset-radar.ts';
import type { TaskReading } from './desktop-task.ts';

export type Reading = {
  state: 'identified' | 'no-composer' | 'ambiguous-composer' | 'no-thread' | 'ambiguous-thread' | 'unsupported-id';
  revision: number;
  threadId: string | null;
  pending?: { threadId: string; turnId: string };
  refreshQuota?: boolean;
  quotaEpoch?: number;
  ownerRevision?: number;
  checkingOwner?: boolean;
  quotaOwner?: QuotaOwner;
  quotaSnapshot?: DesktopQuota;
  usageCache?: CachedUsage;
  cacheOwner?: QuotaOwner;
  cacheSubscribed?: boolean;
  cacheWait?: CacheWait;
  desktopTask?: TaskReading;
  gitAction?: GitAction;
  radarRevision?: number;
  radarAvailable?: boolean;
  tracker?: { open: boolean; serial: number; page: 'overview' | 'radar' | 'settings'; radarRevision?: number;
    workspace?: boolean; usageRevision?: number; localRevision?: number; action?: DashboardAction };
};
export type Presentation = {
  revision: number; threadId: string | null; label: string | null; metrics?: MetricsView; quota?: QuotaView; git?: GitView;
  verifiedTurn?: string;
  quotaEpoch?: number;
  ownerRevision?: number;
  personalPreview?: PersonalPreview;
  quotaGeneration?: number;
  canMirror?: boolean;
  publicRadar?: RadarView;
  tracker?: DashboardView & { serial: number };
};
export type RenderResult = {
  accepted: boolean; visible: boolean; mirrored?: boolean; cacheShown?: boolean;
  readings?: { context: boolean; speed: boolean };
};

export type Page = {
  sample: () => Promise<Reading>;
  taskStatus?: (threadId: string, revision: number) => Promise<TaskReading | null>;
  validGit?: (threadId: string, revision: number, seq: number, taskEpoch?: number, historyVerified?: boolean) => Promise<boolean>;
  present: (next: Presentation) => Promise<RenderResult>;
  dispose: () => Promise<void>;
};
export type Desktop = {
  list: () => Promise<string[]>;
  attach: (id: string) => Promise<Page>;
};
