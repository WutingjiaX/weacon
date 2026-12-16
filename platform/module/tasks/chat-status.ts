/** Business workflow state; turn callbacks move it to in_progress, then in_review on success. */
export const CHAT_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked'] as const;
export type ChatStatus = typeof CHAT_STATUSES[number];

export const CHAT_STATUS_LABELS: Record<ChatStatus, string> = {
  backlog: '待规划',
  todo: '待办',
  in_progress: '进行中',
  in_review: '待审核',
  done: '已完成',
  blocked: '已阻塞',
};

export function isChatStatus(value: unknown): value is ChatStatus {
  return typeof value === 'string' && CHAT_STATUSES.some((status) => status === value);
}
