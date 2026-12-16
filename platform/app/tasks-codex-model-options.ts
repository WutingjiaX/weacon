// Codex owns its model/effort contract; do not import another provider's selector.
export interface CodexComposerModel {
  id?: string;
  model?: string;
  displayName?: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string; description?: string }>;
}

/** Used by this provider's selector and header tag, without persisting defaults. */
export function codexDisplaySelection(
  models: CodexComposerModel[],
  settings: { model?: string; effort?: string },
  runtime: { model?: string; effort?: string },
) {
  const requestedModel = settings.model || runtime.model || '';
  const selected = models.find((entry) => entry.model === requestedModel || entry.id === requestedModel);
  const model = selected?.model || selected?.id || requestedModel;
  const effort = settings.effort || (!settings.model && settings.effort !== '' ? runtime.effort : undefined)
    || selected?.defaultReasoningEffort;
  const label = (selected?.displayName || model || '默认模型') + ' · ' + (effort || '默认强度');
  return { model, effort, label };
}
export function codexModelOptions(models: CodexComposerModel[]) {
  const seen = new Set<string>();
  return models.flatMap((model) => {
    const id = model.model || model.id;
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const efforts = [...new Map((model.supportedReasoningEfforts ?? [])
      .filter((entry) => typeof entry.reasoningEffort === 'string' && entry.reasoningEffort.length > 0)
      .map((entry) => [entry.reasoningEffort!, entry])).values()];
    return [{
      value: id, label: model.displayName || id,
      children: efforts.length ? efforts.map((entry) => ({
        value: entry.reasoningEffort!,
        label: entry.reasoningEffort + (entry.reasoningEffort === model.defaultReasoningEffort ? '（模型默认）' : ''),
        title: entry.description,
      })) : [{ value: '', label: '默认', title: '由运行时决定推理强度' }],
    }];
  });
}
