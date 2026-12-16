export function matchSkillText(value: unknown, query: string): { rank: number[]; indexes: number[] } | null;
export function rankSkills<T extends { name?: unknown; description?: unknown; label?: unknown; enabled?: unknown }>(items: readonly T[], query: string, limit?: number): T[];
