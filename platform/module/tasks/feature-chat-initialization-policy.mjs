const MISSING_SOURCE_SESSION_ERROR = 'chat-session-transfer: source session not found';

export function shouldSkipFeatureSessionTransferError(error) {
  return error instanceof Error && error.message === MISSING_SOURCE_SESSION_ERROR;
}
