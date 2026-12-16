export type VirtualChatScrollDirection = 'backward' | 'forward';

export const VIRTUAL_CHAT_DIAGNOSTIC_LIMIT: number;

export function classifyVirtualChatCorrection(input: {
	inputDirection: VirtualChatScrollDirection | null;
	adjustment: number;
}): { correctionDirection: VirtualChatScrollDirection | null; reverse: boolean };

export function appendBoundedDiagnostic<T>(reports: T[], report: T, limit?: number): T[];
