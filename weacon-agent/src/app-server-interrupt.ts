interface AppServerRequester {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

/** A queued stop races turn startup; an app-server exit must not crash the resident Agent. */
export async function interruptAppServerTurnBestEffort(
  appServer: AppServerRequester,
  threadId: string,
  turnId: string,
  provider: 'Codex' | 'TraeX',
): Promise<boolean> {
  try {
    await appServer.request('turn/interrupt', { threadId, turnId });
    return true;
  } catch (error) {
    console.warn(
      `[weacon-agent] ${provider} pending turn interrupt failed:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}
