/** Pure state decisions shared by routes and executable contract tests. */
export function shouldRollbackReservedSession(dispatch) {
  if (dispatch.ok) return false;
  // A timeout means the Agent may have accepted and started the action. Keep
  // the reservation until its durable terminal callback establishes reality.
  return dispatch.status !== 504;
}

export function terminalNativeSessionMutation(stage, sessionExists) {
  if (stage !== 'chat-done' && stage !== 'chat-failed') return 'none';
  if (sessionExists === false) return 'clear';
  if (sessionExists === true) return 'confirm';
  return 'none';
}
