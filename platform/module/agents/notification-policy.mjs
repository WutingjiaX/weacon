/**
 * Decide whether an action callback should create a user-facing bell notification.
 * Callback persistence and action lifecycle updates are intentionally independent.
 *
 * @param {{ actionType?: string, type: string, notify: boolean }} input
 */
export function shouldCreateCallbackNotification(input) {
  const conclusive = input.type === 'done'
    || input.type === 'failed'
    || input.type === 'cancelled'
    || input.notify;
  if (!conclusive || input.actionType === 'file-search' || input.actionType === 'chat-search') return false;

  // Creating a Task/Chat already exposes its worktree progress in context.
  // Success is routine; failures and cancellations remain actionable.
  return !(input.actionType === 'task-create' && input.type === 'done');
}
