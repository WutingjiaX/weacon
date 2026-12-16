/** Local sessions remain controlled by the user's terminal, even for owners. */
export const LOCAL_CHAT_READ_ONLY = 'LOCAL_CHAT_READ_ONLY';
export const LOCAL_CHAT_READ_ONLY_MESSAGE = '本地对话由终端管理，平台仅支持查看和引用';

const LOCAL_CONTROL_PROVIDERS = new Set(['codex', 'traex', 'dsh', 'antigravity']);
const LOCAL_CONTROL_ACTIONS = new Set([...LOCAL_CONTROL_PROVIDERS].map(provider => `task-chat-send-${provider}`));

/** @param {unknown} provider */
export function isLocalControlProvider(provider) { return LOCAL_CONTROL_PROVIDERS.has(String(provider)); }

/** @param {string} action */
export function isLocalControlAction(action) { return LOCAL_CONTROL_ACTIONS.has(action); }

/** @param {{chat_kind?: string} | null | undefined} chat */
export function isLocalChat(chat) { return chat?.chat_kind === 'local-chat'; }

/** @param {{workspace_kind?: string} | null | undefined} task */
export function isLocalTask(task) { return task?.workspace_kind === 'local'; }

/** @param {{chat_kind?: string} | null | undefined} chat */
export function chatCapabilities(chat) {
  const local = isLocalChat(chat);
  return { read: true, reference: true, metadata: true, continue: !local, control: !local, nativeDelete: !local, fork: !local };
}

const TASK_OPERATIONS = new Set([
  'task-create', 'task-delete', 'task-archive', 'task-add-repo', 'task-git',
  'task-automation-retry', 'task-automation-cancel', 'task-automation-scan', 'task-automation-list',
  'task-script-start', 'task-script-stop', 'task-script-restart', 'task-script-list', 'task-script-logs',
  'terminal-ticket', 'file-read', 'file-write', 'file-list', 'file-search', 'chat-resource',
]);

/** Actions that must resolve their target before dispatching a side effect.
 * @param {string} type
 * @param {unknown} value
 */
export function guardLocalAction(type, value) {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  if (type.startsWith('task-chat-send')) return payload.operation !== 'history';
  if (type === 'chat-session-transfer') return ['fork-native', 'delete-native'].includes(payload.operation);
  return TASK_OPERATIONS.has(type);
}

/** @param {boolean} local @param {string} operation */
export function allowsLocalOperation(local, operation) {
  return !local || ['read', 'inspect', 'receipt', 'queue-list', 'metadata', 'reference'].includes(operation);
}
