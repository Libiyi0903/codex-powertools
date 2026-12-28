export type Channel = 'main' | 'dev';
export type DesktopPreferences = {
  revision: number;
  enabled: boolean;
  autoCheckUpdates: boolean;
  autoInstallUpdates: boolean;
  authorizedChannel?: Channel;
};
export type PreferenceAction =
  `pt:pref:${'enabled'|'autoCheckUpdates'}:${0|1}:${number}` |
  `pt:pref:autoInstallUpdates:${0|1}:${number}:${Channel}`;
export type MaintenanceAction = import('./enhancements.ts').ExtensionAction | 'pt:check' | 'pt:activity' | 'pt:later' | `pt:later:${string}` |
  PreferenceAction | `pt:channel:${Channel}` | `pt:confirm:${string}`;

export type Choice = { token: string; version: string; channel?: Channel; size?: number; notes: string };
export type UpdateNotice = { version: string; channel: Channel; source: boolean };
export type MaintenanceView = {
  updaterVersion?: number;
  ubuntu?: 'paired' | 'standalone';
  preferences?: DesktopPreferences;
  extensions?: import('./enhancements.ts').ExtensionSettings;
  preferenceError?: string;
  autoInstallBlocked?: string;
  manualInstallBlocked?: string;
  alternateBlocked?: string;
  activityCheck?: {
    state: 'ready' | 'checking' | 'idle' | 'busy' | 'unknown';
    at?: number;
    dot?: 'idle' | 'busy' | 'unknown';
    dotReason?: string;
  };
  source: 'source' | 'package';
  activeVersion: string;
  installed?: string;
  channel: Channel;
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
  /** Already in local history. Only an explicit switch may download this package. */
  sourcePackage?: Choice;
  alternate?: Choice;
  components: string[];
};

export interface MaintenanceBridge {
  view(): MaintenanceView | undefined;
  dispatch(action: MaintenanceAction): void;
}
