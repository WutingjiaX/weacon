type Request = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Read metadata only. Never resume a thread or expose provider config contents. */
export async function readCodexComposerSelection(
  request: Request,
  sessionId: string,
  cwd: string,
  models: unknown[],
): Promise<{ currentModel?: string; currentEffort?: string }> {
  let threadModel: string | undefined;
  let threadEffort: string | undefined;
  if (sessionId) {
    try {
      const response = await request('thread/read', { threadId: sessionId, includeTurns: false });
      const thread = response.thread as Record<string, unknown> | undefined;
      threadModel = typeof thread?.model === 'string' && thread.model ? thread.model : undefined;
      threadEffort = typeof thread?.reasoningEffort === 'string' && thread.reasoningEffort ? thread.reasoningEffort : undefined;
      if (threadModel && threadEffort) return { currentModel: threadModel, currentEffort: threadEffort };
    } catch { /* Older threads may not expose metadata; read the user's effective config below. */ }
  }
  const inventory = models.filter((model): model is Record<string, unknown> => Boolean(model && typeof model === 'object'));
  try {
    const response = await request('config/read', { cwd, includeLayers: false });
    const config = response.config as Record<string, unknown> | undefined;
    const fallback = inventory.find((model) => model.isDefault === true);
    const configuredModel = typeof config?.model === 'string' && config.model ? config.model
      : typeof fallback?.model === 'string' ? fallback.model
        : typeof fallback?.id === 'string' ? fallback.id : undefined;
    const model = threadModel || configuredModel;
    const selected = inventory.find((candidate) => candidate.model === model || candidate.id === model);
    return {
      currentModel: model,
      currentEffort: threadEffort || ((!threadModel || threadModel === configuredModel) && typeof config?.model_reasoning_effort === 'string'
        ? config.model_reasoning_effort : undefined)
        || (typeof selected?.defaultReasoningEffort === 'string' ? selected.defaultReasoningEffort : undefined),
    };
  } catch {
    // Keep any known thread model even if config discovery is unavailable.
    if (!threadModel) return {};
    const selected = inventory.find((candidate) => candidate.model === threadModel || candidate.id === threadModel);
    return { currentModel: threadModel, currentEffort: threadEffort
      || (typeof selected?.defaultReasoningEffort === 'string' ? selected.defaultReasoningEffort : undefined) };
  }
}
