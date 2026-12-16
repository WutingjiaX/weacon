import { row, type Row } from './acp.js';

function contentText(value: unknown): string {
  const item = row(value);
  if (item.type === 'text') return String(item.text ?? '');
  if (item.type === 'resource') return String(row(item.resource).text ?? '');
  if (item.type === 'resource_link') return `${String(item.name ?? 'Attachment')} (${String(item.uri ?? '')})`;
  return '';
}

/** One converter for both live session/update notifications and native replay. */
export class AntigravityEvents {
  private sequence = 0;
  private message: { id: string; type: string; text: string; content?: Row[] } | undefined;
  private tools = new Map<string, Row>();
  answer = '';
  readonly events: Row[] = [];
  constructor(private emit: (event: Row) => void = () => {}, private readonly prefix = 'agy') {}
  private push(event: Row): void { this.events.push(event); this.emit(event); }
  flush(): void {
    if (!this.message) return;
    const message = this.message; this.message = undefined;
    if (message.type === 'agentMessage') this.answer = message.text;
    this.push({ method: 'item/completed', params: { item: message } });
  }
  failOpenTools(): void {
    for (const [toolCallId, tool] of this.tools) {
      if (tool.status !== 'completed' && tool.status !== 'failed') {
        this.update({ update: { ...tool, sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' } });
      }
    }
  }
  update(params: Row, includeUsers = false): void {
    const update = row(params.update);
    const type = String(update.sessionUpdate ?? '');
    if (['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk'].includes(type)) {
      if (type === 'user_message_chunk' && !includeUsers) return;
      const itemType = type === 'agent_message_chunk' ? 'agentMessage' : type === 'user_message_chunk' ? 'userMessage' : 'reasoning';
      const id = typeof update.messageId === 'string' ? update.messageId : undefined;
      if (this.message && (this.message.type !== itemType || (id && id !== this.message.id))) this.flush();
      this.message ??= { id: id ?? `${this.prefix}-message-${this.sequence++}`, type: itemType, text: '' };
      const delta = contentText(update.content);
      this.message.text += delta;
      if (itemType === 'userMessage') {
        const part = row(update.content);
        (this.message.content ??= []).push(part.type === 'image'
          ? { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.data } }
          : part);
      }
      // Shared timeline understands cumulative item updates. Final completion replaces them.
      if (itemType === 'reasoning') this.push({ method: 'item/started', params: { item: { ...this.message, summary: [{ text: this.message.text }] } } });
      else if (itemType === 'agentMessage') this.push({ type: 'item.updated', item: { id: this.message.id, type: 'agent_message', text: delta, textDelta: true } });
      return;
    }
    if (type === 'tool_call' || type === 'tool_call_update') {
      this.flush();
      const id = String(update.toolCallId ?? '');
      if (!id) return;
      const merged = { ...this.tools.get(id), ...update };
      this.tools.set(id, merged);
      const content = Array.isArray(merged.content) ? merged.content : [];
      const detail = content.map(value => {
        const part = row(value);
        return part.type === 'diff' ? `${part.path ?? ''}\n${part.oldText ?? ''}\n→\n${part.newText ?? ''}` : contentText(part.content ?? part);
      }).filter(Boolean).join('\n');
      const terminal = merged.status === 'completed' || merged.status === 'failed';
      this.push({ method: terminal ? 'item/completed' : 'item/started', params: { item: {
        id, type: 'mcpToolCall', tool: String(merged.title ?? merged.kind ?? 'Antigravity tool'),
        arguments: merged.rawInput, result: detail || merged.rawOutput, status: merged.status,
      } } });
    }
  }
}

export interface AgModel { id: string; model: string; displayName: string; supportedReasoningEfforts: { reasoningEffort: string }[] }
export function configModels(setup: Row): { models: AgModel[]; currentModel?: string; currentEffort?: string; modelOption?: string; effortOption?: string } {
  const options = Array.isArray(setup.configOptions) ? setup.configOptions.map(row) : [];
  const model = options.find(option => option.category === 'model' || option.id === 'model');
  const effort = options.find(option => option.category === 'thought_level' || /thinking|effort/.test(String(option.id)));
  const flatten = (value: unknown): Row[] => (Array.isArray(value) ? value : []).flatMap(raw => {
    const option = row(raw); return Array.isArray(option.options) ? flatten(option.options) : [option];
  });
  const efforts = flatten(effort?.options).filter(option => typeof option.value === 'string').map(option => ({ reasoningEffort: String(option.value) }));
  const legacy = row(setup.models);
  const models = model ? flatten(model.options).map(option => ({ id: String(option.value), model: String(option.value), displayName: String(option.name ?? option.value), supportedReasoningEfforts: efforts }))
    : (Array.isArray(legacy.availableModels) ? legacy.availableModels : []).map(raw => { const option = row(raw); return { id: String(option.modelId), model: String(option.modelId), displayName: String(option.name ?? option.modelId), supportedReasoningEfforts: efforts }; });
  return { models, currentModel: typeof model?.currentValue === 'string' ? model.currentValue : typeof legacy.currentModelId === 'string' ? legacy.currentModelId : undefined,
    currentEffort: typeof effort?.currentValue === 'string' ? effort.currentValue : undefined,
    modelOption: model ? String(model.id) : undefined, effortOption: effort ? String(effort.id) : undefined };
}
