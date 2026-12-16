export const ANTIGRAVITY_HISTORY_FORMAT = 'antigravity-history-v1';

export function isAntigravityReferenceTransferId(value: unknown): value is string {
  return typeof value === 'string' && /^antigravity-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
