export interface SearchVisibility { sql: string; params: string[] }
export function buildDevboxSearchVisibility(actorIds: readonly string[]): SearchVisibility;
export function buildRequirementSearchVisibility(actorIds: readonly string[]): SearchVisibility;
export function buildChatSearchVisibility(actorIds: readonly string[]): SearchVisibility;
export function buildTaskSearchVisibility(actorIds: readonly string[]): SearchVisibility;
export function buildLocalChatDiscovery(actorIds: readonly string[], schemaReady: boolean): SearchVisibility;
