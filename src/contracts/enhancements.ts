export type ExportTurn = { key: string; user: string; assistant: string; attachments?: string[] };
export type ExtensionAction = `pt:ext:${keyof ExtensionFlags}:${0|1}:${number}:${number}`;
export type ExtensionSettings = { revision: number; flags: ExtensionFlags; error?: string };
export type ExtensionFlags = { exportChat: boolean; handoff: boolean };
