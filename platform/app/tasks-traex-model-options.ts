// TraeX owns its model/effort contract; do not import another provider's selector.
export interface TraeXComposerModel {
  id?: string;
  model?: string;
  modelProviderId?: string | null;
  displayName?: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string; description?: string }>;
}

type TraeXSelection = { model?: string; modelProviderId?: string; effort?: string };

export function traexModelKey(model: string, modelProviderId?: string | null) {
  return JSON.stringify([model, modelProviderId ?? null]);
}

/** Used by this provider's selector and header tag, without persisting defaults. */
export function traexDisplaySelection(
  models: TraeXComposerModel[],
  settings: TraeXSelection,
  runtime: TraeXSelection,
) {
  const requestedModel = settings.model || runtime.model || '';
  const requestedProviderId = settings.model ? settings.modelProviderId : runtime.modelProviderId;
  const matches = models.filter((entry) => entry.model === requestedModel || entry.id === requestedModel);
  const routes = new Set(matches.map((entry) => traexModelKey(entry.model || entry.id || '', entry.modelProviderId)));
  const selected = requestedProviderId
    ? matches.find((entry) => entry.modelProviderId === requestedProviderId)
    : routes.size === 1 ? matches[0] : undefined;
  const model = selected?.model || selected?.id || requestedModel;
  const modelProviderId = selected?.modelProviderId || requestedProviderId;
  const effort = settings.effort || (!settings.model && settings.effort !== '' ? runtime.effort : undefined)
    || selected?.defaultReasoningEffort;
  const source = modelProviderId && routes.size > 1 ? `（${modelProviderId}）` : '';
  const label = (selected?.displayName || model || '默认模型') + source + ' · ' + (effort || '默认强度');
  return { model, effort, label, ...(modelProviderId ? { modelProviderId } : {}) };
}
export function traexModelOptions(models: TraeXComposerModel[]) {
  const routes = new Map<string, { model: string; entry: TraeXComposerModel }>();
  const counts = new Map<string, number>();
  for (const entry of models) {
    const model = entry.model || entry.id;
    if (!model) continue;
    const key = traexModelKey(model, entry.modelProviderId);
    if (routes.has(key)) continue;
    routes.set(key, { model, entry });
    counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  return [...routes].map(([key, { model, entry }]) => {
    const efforts = [...new Map((entry.supportedReasoningEfforts ?? [])
      .filter((entry) => typeof entry.reasoningEffort === 'string' && entry.reasoningEffort.length > 0)
      .map((entry) => [entry.reasoningEffort!, entry])).values()];
    const source = (counts.get(model) ?? 0) > 1 ? `（${entry.modelProviderId || '供应商未知'}）` : '';
    return {
      value: key, model, modelProviderId: entry.modelProviderId ?? undefined,
      label: (entry.displayName || model) + source,
      defaultEffort: entry.defaultReasoningEffort,
      children: efforts.length ? efforts.map((effort) => ({
        value: effort.reasoningEffort!,
        label: effort.reasoningEffort + (effort.reasoningEffort === entry.defaultReasoningEffort ? '（模型默认）' : ''),
        title: effort.description,
      })) : [{ value: '', label: '默认', title: '由运行时决定推理强度' }],
    };
  });
}
