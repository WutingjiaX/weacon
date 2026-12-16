const OPTIONAL_PROBE_ACTIONS = new Set(['aiagent-capabilities', 'ping', 'port-list']);
const RETRYABLE_TRANSPORT_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

export function isOptionalProbeAction(actionType: string): boolean {
  return OPTIONAL_PROBE_ACTIONS.has(actionType);
}

export function canDispatchThroughCircuit(actionType: string, openUntil: number, now = Date.now()): boolean {
  return openUntil <= now || actionType === 'ping';
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  if ('cause' in error) return errorCode(error.cause);
  return undefined;
}

export function shouldRetryProbeTransportError(actionType: string, error: unknown): boolean {
  const code = errorCode(error);
  return isOptionalProbeAction(actionType) && code != null && RETRYABLE_TRANSPORT_CODES.has(code);
}

export async function requestWithProbeRetry<T>(
  actionType: string,
  request: () => Promise<T>,
  retryDelayMs: number,
): Promise<T> {
  try {
    return await request();
  } catch (firstError) {
    if (!shouldRetryProbeTransportError(actionType, firstError)) throw firstError;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    return request();
  }
}

export function transportErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (!cause) return error.message;
  if (cause instanceof Error) {
    const code = errorCode(cause);
    return `${error.message}: ${cause.message}${code ? ` (${code})` : ''}`;
  }
  if (typeof cause === 'object' && cause && 'message' in cause) {
    const code = errorCode(cause);
    return `${error.message}: ${String(cause.message)}${code ? ` (${code})` : ''}`;
  }
  return `${error.message}: ${String(cause)}`;
}
