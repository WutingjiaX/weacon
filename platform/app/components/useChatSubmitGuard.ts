'use client';

import { useMemo } from 'react';

const SUBMIT_DEBOUNCE_MS = 500;

type Submit = () => Promise<void>;

/** State belongs to the page, so remounting a keyed Chat panel cannot reset a pending send. */
export function createChatSubmitGuardRegistry(now: () => number = () => performance.now()) {
  const states = new Map<string, { submitting: boolean; nextAllowedAt: number }>();
  return (chatId: string) => async (submit: Submit): Promise<void> => {
    const timestamp = now();
    // Retain only pending requests and recent clicks; visiting a Chat allocates no state.
    for (const [id, state] of states) {
      if (!state.submitting && timestamp >= state.nextAllowedAt) states.delete(id);
    }
    if (states.has(chatId)) return;
    const state = { submitting: true, nextAllowedAt: timestamp + SUBMIT_DEBOUNCE_MS };
    states.set(chatId, state);
    try {
      await submit();
    } finally {
      state.submitting = false;
      if (now() >= state.nextAllowedAt) states.delete(chatId);
    }
  };
}

export function createChatSubmitGuard(now?: () => number) {
  return createChatSubmitGuardRegistry(now)('standalone');
}

const sharedChatSubmitGuard = createChatSubmitGuardRegistry();

/** Every mounted instance uses the same registry, including a later remount of the same Chat. */
export function useChatSubmitGuard(chatId: string) {
  return useMemo(() => sharedChatSubmitGuard(chatId), [chatId]);
}
