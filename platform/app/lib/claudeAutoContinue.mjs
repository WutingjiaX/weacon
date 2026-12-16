export const CLAUDE_AUTO_CONTINUE_MAX_ATTEMPTS = 3;

export function isClaudeAutoContinueFailure(provider, stage, payload) {
  return provider === 'claude-code'
    && stage === 'chat-failed'
    && payload?.code === 1
    && payload?.error === 'claude exited with code 1'
    && payload?.interrupted !== true
    && payload?.sessionExists === true;
}

export function nextClaudeAutoContinueAttempt(payload) {
  const current = payload?.origin === 'claude-auto-continue'
    ? Number(payload.autoContinue?.attempt ?? 0)
    : 0;
  if (!Number.isSafeInteger(current) || current < 0 || current >= CLAUDE_AUTO_CONTINUE_MAX_ATTEMPTS) return null;
  return current + 1;
}

export function isInteractiveClaudeAutoContinueSource(turnOrigin, promptContext, settledPayload) {
  if (turnOrigin === 'interactive') return true;
  if (turnOrigin) return false;
  if (settledPayload) {
    return settledPayload.origin === undefined
      || settledPayload.origin === 'user'
      || settledPayload.origin === 'claude-auto-continue';
  }
  return promptContext?.trigger === 'user' && promptContext?.origin !== 'user_bot';
}
