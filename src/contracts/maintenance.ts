export type Channel = 'main' | 'dev';
export type Density = 'compact' | 'standard' | 'detail';
export type MaintenanceAction = 'pt:check' | 'pt:later' | `pt:later:${string}` |
  `pt:channel:${Channel}` | `pt:density:${Density}` | `pt:confirm:${string}`;

export type Choice = { token: string; version: string; channel?: Channel; size?: number; notes: string };
export type UpdateNotice = { version: string; channel: Channel; source: boolean };
export type MaintenanceView = {
  updaterVersion?: number;
  source: 'source' | 'package';
  activeVersion: string;
  installed?: string;
  channel: Channel;
  density: Density;
  local: boolean;
  eligible: boolean;
  watching: boolean;
  phase: 'idle' | 'checking' | 'ready' | 'current' | 'applying' | 'pending' | 'error';
  checkedAt?: number;
  cached?: boolean;
  retryAt?: number;
  deferred?: boolean;
  message?: string;
  available?: Choice;
  alternate?: Choice;
  components: string[];
};

export interface MaintenanceBridge {
  view(): MaintenanceView | undefined;
  dispatch(action: MaintenanceAction): void;
}
