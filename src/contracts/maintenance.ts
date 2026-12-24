export type Channel = 'main' | 'dev';
export type Density = 'compact' | 'standard' | 'detail';
export type MaintenanceAction = 'pt:check' | 'pt:later' |
  `pt:channel:${Channel}` | `pt:density:${Density}` | `pt:confirm:${string}`;

export type Choice = { token: string; version: string; channel?: Channel; size?: number; notes: string };
export type MaintenanceView = {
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
  message?: string;
  available?: Choice;
  alternate?: Choice;
  components: string[];
};

export interface MaintenanceBridge {
  view(): MaintenanceView | undefined;
  dispatch(action: MaintenanceAction): void;
}
