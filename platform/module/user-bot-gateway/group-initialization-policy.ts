import { isChatProvider, type ChatProvider } from '../tasks/providers';

/** Card callbacks may expose form values on either the normalized or raw event. */
export function parseGroupCardRevision(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const revision = (value as Record<string, unknown>).revision;
  return typeof revision === 'string' && /^[1-9]\d{0,19}$/.test(revision) ? revision : null;
}

export function parseGroupFormSelection(input: unknown, name: string): string | null {
  if (!input || typeof input !== 'object') return null;
  const root = input as Record<string, unknown>;
  const event = root.event && typeof root.event === 'object' ? root.event as Record<string, unknown> : root;
  const action = event.action && typeof event.action === 'object' ? event.action as Record<string, unknown> : event;
  const form = action.form_value ?? action.formValue;
  if (!form || typeof form !== 'object' || Array.isArray(form)) return null;
  const raw = (form as Record<string, unknown>)[name];
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).value : raw;
  return typeof value === 'string' ? value : null;
}

export function parseGroupTemplateSelection(input: unknown): number | null {
  const value = parseGroupFormSelection(input, 'repository_template');
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

export function unfinishedAutomationKeys(steps: unknown): string[] {
  if (!Array.isArray(steps)) throw new Error('DevBox 返回的初始化脚本列表无效');
  if (steps.some((step) => step?.status === 'running')) throw new Error('初始化脚本仍在运行，请等待执行结束后重试');
  const keys = steps.filter((step) => step?.status !== 'succeeded').map((step) => {
    if (typeof step?.executionKey !== 'string' || !step.executionKey) throw new Error('初始化脚本缺少 executionKey');
    return step.executionKey as string;
  });
  if (!keys.length) throw new Error('没有可重试的初始化脚本，请进入平台检查任务状态');
  return [...new Set(keys)];
}

export function groupRetryKind(task: { archived_at: unknown; worktree_status: string; setup_status: string }): 'create' | 'setup' {
  if (task.archived_at) throw new Error('任务已归档，不能重新初始化');
  if (task.worktree_status === 'failed') return 'create';
  // A cancelled run can leave completed blocking steps in a runnable state.
  // Callers must already have claimed an error card; successful cards cannot invoke this path.
  if (task.worktree_status === 'ready' && ['failed', 'cancelled', 'blocking_succeeded', 'succeeded', 'warning'].includes(task.setup_status)) return 'setup';
  throw new Error('任务正在初始化或已经就绪，请刷新卡片后查看');
}

export function parseGroupDevboxSelection(input: unknown): string | null {
  const value = parseGroupFormSelection(input, 'devbox');
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

export function parseGroupProviderSelection(input: unknown): ChatProvider | null {
  const value = parseGroupFormSelection(input, 'ai_agent');
  return isChatProvider(value) ? value : null;
}
