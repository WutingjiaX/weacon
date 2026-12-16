export const WORKTREE_WELCOME_ACTION_TYPES = ['new_chat', 'url', 'webhook'] as const;

export type WorktreeWelcomeActionType = typeof WORKTREE_WELCOME_ACTION_TYPES[number];

export interface WorktreeWelcomeAction {
  type: WorktreeWelcomeActionType;
  label: string;
  value: string;
}

function defaultActionLabel(type: WorktreeWelcomeActionType): string {
  if (type === 'new_chat') return '新建对话';
  if (type === 'url') return '打开链接';
  return '调用 Webhook';
}

export function parseWorktreeWelcomeActions(value: unknown): WorktreeWelcomeAction[] {
  if (value == null || value === '') return [];
  const input = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!Array.isArray(input) || input.length > 5) throw new Error('欢迎操作按钮最多配置 5 个');
  return input.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${index + 1} 个欢迎操作无效`);
    const raw = item as Record<string, unknown>;
    if (!WORKTREE_WELCOME_ACTION_TYPES.includes(raw.type as WorktreeWelcomeActionType)) {
      throw new Error(`第 ${index + 1} 个欢迎操作类型无效`);
    }
    if (typeof raw.value !== 'string' || !raw.value.trim()) throw new Error(`第 ${index + 1} 个欢迎操作内容不能为空`);
    const type = raw.type as WorktreeWelcomeActionType;
    const label = raw.label === undefined ? defaultActionLabel(type)
      : typeof raw.label === 'string' ? raw.label.trim() : '';
    if (!label || label.length > 40) throw new Error(`第 ${index + 1} 个欢迎操作按钮文案无效`);
    const actionValue = raw.value.trim();
    const max = type === 'url' ? 2_000 : type === 'webhook' ? 64 : 4_000;
    if (actionValue.length > max) throw new Error(`第 ${index + 1} 个欢迎操作内容过长`);
    if (type === 'url') {
      const url = new URL(actionValue);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('欢迎按钮 URL 必须是无账号密码的 HTTPS 地址');
    }
    if (type === 'webhook' && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(actionValue)) {
      throw new Error('Webhook 必须填写有效的 Target ID');
    }
    return { type, label, value: actionValue };
  });
}

export function parseStoredWorktreeActions(value: unknown): WorktreeWelcomeAction[] {
  try {
    return parseWorktreeWelcomeActions(value);
  } catch {
    return [];
  }
}
