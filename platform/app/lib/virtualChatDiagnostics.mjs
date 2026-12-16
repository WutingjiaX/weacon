export const VIRTUAL_CHAT_DIAGNOSTIC_LIMIT = 20;

/**
 * Describes whether an adjustment actually sent to the scroll element fights
 * the user's current wheel/touch intent. Directions describe changes in
 * scrollTop: positive is forward and negative is backward.
 */
export function classifyVirtualChatCorrection({
  inputDirection,
  adjustment,
}) {
  const correctionDirection = adjustment < 0 ? 'backward' : adjustment > 0 ? 'forward' : null;
  return {
    correctionDirection,
    reverse: inputDirection != null && correctionDirection != null && inputDirection !== correctionDirection,
  };
}

export function appendBoundedDiagnostic(reports, report, limit = VIRTUAL_CHAT_DIAGNOSTIC_LIMIT) {
  const next = [...reports, report];
  return next.length > limit ? next.slice(next.length - limit) : next;
}
