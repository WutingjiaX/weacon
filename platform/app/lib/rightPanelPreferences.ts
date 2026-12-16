export type RightPanelTab = 'file' | 'script' | 'port' | 'git' | 'shell' | 'requirement' | 'sharing' | 'temporary-chat' | 'lineage';

export interface RightPanelRequest {
  tab: RightPanelTab;
  taskId?: string;
  filePath?: string;
  absoluteFilePath?: string;
  fileLine?: number;
  requestId?: string;
  suppressOpen?: boolean;
}

const RIGHT_PANEL_TAB_STORAGE_KEY = 'weacon.right-panel.tab';
export const OPEN_RIGHT_PANEL_EVENT = 'weacon:open-right-panel';

export function readRightPanelTab(): RightPanelTab {
  try {
    const value = window.localStorage.getItem(RIGHT_PANEL_TAB_STORAGE_KEY);
    if (value === 'hooks') return 'script';
    return value === 'script' || value === 'port' || value === 'git' || value === 'shell' || value === 'requirement' || value === 'sharing' || value === 'temporary-chat' || value === 'lineage' ? value : 'file';
  } catch {
    return 'file';
  }
}

export function persistRightPanelTab(tab: RightPanelTab | 'hooks'): void {
  const normalizedTab = tab === 'hooks' ? 'script' : tab;
  try {
    window.localStorage.setItem(RIGHT_PANEL_TAB_STORAGE_KEY, normalizedTab);
  } catch {
    // Keep the in-memory interaction working when persistence is unavailable.
  }
}

export function requestRightPanel(tab: RightPanelTab): void {
  persistRightPanelTab(tab);
  window.dispatchEvent(new CustomEvent<RightPanelRequest>(OPEN_RIGHT_PANEL_EVENT, { detail: { tab } }));
}

export function requestWorktreeFile(taskId: string, filePath: string, fileLine?: number): boolean {
  const detail: RightPanelRequest = { tab: 'file', taskId, filePath, fileLine, requestId: crypto.randomUUID() };
  const event = new CustomEvent<RightPanelRequest>(OPEN_RIGHT_PANEL_EVENT, {
    cancelable: true,
    detail,
  });
  window.dispatchEvent(event);
  if (!detail.suppressOpen) persistRightPanelTab('file');
  return event.defaultPrevented;
}

export function requestDevboxFile(absoluteFilePath: string, target?: { taskId?: string; filePath?: string; line?: number }): boolean {
  const detail: RightPanelRequest = {
    tab: 'file',
    taskId: target?.taskId,
    filePath: target?.filePath,
    fileLine: target?.line,
    absoluteFilePath,
    requestId: crypto.randomUUID(),
  };
  const event = new CustomEvent<RightPanelRequest>(OPEN_RIGHT_PANEL_EVENT, {
    cancelable: true,
    detail,
  });
  window.dispatchEvent(event);
  if (!detail.suppressOpen) persistRightPanelTab('file');
  return event.defaultPrevented;
}
