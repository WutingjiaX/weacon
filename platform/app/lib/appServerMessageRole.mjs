const SKILL_ENVELOPE = /^\s*<skill(?:\s[^>]*)?>[\s\S]*<\/skill>\s*$/i;
const CONTEXT_ENVELOPES = /^(?:\s*<(environment_context|recommended_plugins|system-reminder)(?:\s[^>]*)?>[\s\S]*?<\/\1>)+\s*$/;
const AGENTS_INSTRUCTIONS = /^\s*# AGENTS\.md instructions for [^\n]+\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>([\s\S]*)$/;

/** Model bootstrap input (including TraeX system reminders) may be persisted with role=user. */
export function isHiddenAppServerUserMessage(text) {
	if (typeof text !== 'string') return false;
	if (CONTEXT_ENVELOPES.test(text)) return true;
	const instructions = AGENTS_INSTRUCTIONS.exec(text);
	return !!instructions && (!instructions[1].trim() || CONTEXT_ENVELOPES.test(instructions[1]));
}

/**
 * Codex emits expanded Skill instructions as a user_message because they are
 * injected into the model input. They are agent runtime context, not text
 * authored by the person using Weacon, so the chat UI should render them on
 * the agent side.
 */
export function isAgentInjectedUserMessage(text) {
	return typeof text === 'string' && SKILL_ENVELOPE.test(text);
}
