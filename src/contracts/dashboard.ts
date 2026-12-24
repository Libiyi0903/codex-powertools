import type { QuotaView } from './quota.ts';
import type { PersonalResetView } from './personal-reset.ts';
import type { RadarView } from './reset-radar.ts';
import type { UsageView } from './account-usage.ts';
import type { LocalView } from './local-usage.ts';

import type { MaintenanceAction, MaintenanceView } from './maintenance.ts';
export type DashboardAction = 'refresh' | 'verify' | 'usage' | 'local' | MaintenanceAction;
export type DashboardView = {
  overviewRefreshing?: boolean;
  settings?: MaintenanceView;
  radar?: RadarView; personal?: PersonalResetView; quota: QuotaView;
  usage?: UsageView; usageRevision?: number;
  local?: LocalView; localRevision?: number;
};
