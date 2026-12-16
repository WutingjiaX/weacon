/** Keep the first terminal error; a failed spawn also emits close afterwards. */
export function createClaudeTurnReporter(send: (stage: string, payload: Record<string, unknown>) => Promise<boolean>) {
  let spawned = false;
  let terminal = false;
  return {
    spawned() { spawned = true; },
    report(stage: string, payload: Record<string, unknown>): Promise<boolean> {
      if (terminal) return Promise.resolve(false);
      if (stage === 'chat-done' || stage === 'chat-failed') terminal = true;
      return send(stage, {
        ...payload,
        ...(stage === 'chat-failed' && !spawned && payload.interrupted !== true
          ? { inputNotDelivered: true } : {}),
      });
    },
  };
}
