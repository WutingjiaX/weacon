export function parseCardActionIndex(value: unknown): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const actionIndex = (value as Record<string, unknown>).actionIndex;
  return typeof actionIndex === 'number' && Number.isSafeInteger(actionIndex) && actionIndex >= 0
    ? actionIndex
    : null;
}
