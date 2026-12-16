export type Row = Record<string, unknown>;
export const DSH_VERSION = '0.2.2-alpha.2';
export const DSH_RUNTIME_REVISION = `${DSH_VERSION}-r2`;
export const DSH_ACTION = 'task-chat-send-dsh';
export function record(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}
export function textBlocks(value: unknown): string {
  return Array.isArray(value) ? value.map((part) => {
    const block = record(part);
    return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
  }).join('') : '';
}
export function safeId(value: unknown, label = 'id'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error(`invalid dsh ${label}`);
  return value;
}
export interface NativeEvent extends Row { type: string; seq: number; data: Row }
export interface RuntimeManifest { version: 1; revision: string; dshVersion: string; lockSha256: string; node: string; root: string }
export interface DshModel { id: string; model: string; provider: string; displayName: string; input: string[]; supportedReasoningEfforts: Array<{ reasoningEffort: string }> }
export interface DshLaunch extends Row {
  operation: 'turn' | 'history' | 'stat' | 'export' | 'options' | 'probe' | 'credentials';
  home: string; cwd: string; sessionId: string; resume: boolean; patch: string;
  provider: string; model: string; effort?: string; content: Row[]; command?: string;
  permission: 'workspace-write' | 'danger-full-access'; plan: boolean;
}
