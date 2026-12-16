/**
 * Restore only the PTY for the selected Task. A terminal the user is already
 * watching remains selected through the transition from request ID to Chat ID.
 * @template {{taskId: string, requestId: string, running: boolean, chatId?: string}} Session
 * @param {Session[]} sessions
 * @param {{taskId: string | null, chatId: string | null}} selection
 * @param {string | undefined} watchedRequest
 * @param {string | null} dismissedRequest
 * @returns {Session | undefined}
 */
export function pendingDesktopSession(sessions, selection, watchedRequest, dismissedRequest) {
  if (!selection.taskId || selection.chatId) return undefined;
  const candidates = sessions.filter(session => session.taskId === selection.taskId && session.requestId !== dismissedRequest);
  return candidates.find(session => session.requestId === watchedRequest)
    ?? candidates.find(session => session.running && !session.chatId);
}
