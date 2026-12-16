import type { ChatProvider } from './tasks/providers';

export interface AgentErrorEnvelope {
	version: 1;
	code: string;
	category: 'content_policy' | 'authentication' | 'permission' | 'rate_limit' | 'context_limit' | 'network' | 'process_exit' | 'interrupted' | 'unknown';
	message: string;
	suggestion?: string;
	retryable: boolean;
	provider?: ChatProvider;
	providerCode?: string;
	technicalDetail?: string;
	exitCode?: number;
	actionId?: string;
}

export function normalizeAgentError(payload: unknown, context?: {
	provider?: ChatProvider;
	providerLabel?: string;
	actionId?: string;
	interrupted?: boolean;
}): AgentErrorEnvelope;
export function agentErrorText(error: AgentErrorEnvelope): string;
