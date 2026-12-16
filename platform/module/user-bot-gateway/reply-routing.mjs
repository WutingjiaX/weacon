/**
 * Decide whether a Bot-card reply can continue the referenced provider
 * session. Sender admission is enforced at ingress; it intentionally does not
 * narrow resume access here.
 *
 * @param {{
 *   collaborationActor: { kind: 'user' | 'app' } | null,
 *   referencedTurn: { taskId: string, provider: string } | null,
 *   referencedChat: { owner_sso_id: string, task_id: string, provider: string, session_id: string | null } | null,
 *   ownerSsoId: string,
 *   taskId: string,
 *   provider: string,
 * }} input
 */
export function decideBotReplyRouting(input) {
	const resumeReferencedChat = Boolean(
		input.referencedTurn
		&& input.referencedChat
		&& input.referencedTurn.taskId === input.taskId
		&& input.referencedTurn.provider === input.provider
		&& input.referencedChat.owner_sso_id === input.ownerSsoId
		&& input.referencedChat.task_id === input.taskId
		&& input.referencedChat.provider === input.provider
		&& input.referencedChat.session_id,
	);
	return {
		resumeReferencedChat,
		createCollaboration: input.collaborationActor?.kind === 'user' && !resumeReferencedChat,
	};
}
