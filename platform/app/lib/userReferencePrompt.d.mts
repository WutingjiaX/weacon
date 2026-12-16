export interface UserSessionReference { userId: string; name: string; referenceId: string; path: string }
export function parseLeadingUserSessionPrompt(value: string): { text: string; reference: UserSessionReference | null } | null;
export function userSessionDisplayText(text: string, references: UserSessionReference[]): string;
