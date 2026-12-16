import type { NotifyUi } from './notify-ui.ts';
import { parseNotifyWebhookDestination, type NotifyWebhookDestination } from './notify-webhook-config.ts';
import { buildNotificationBody, buildNotificationHeader } from '../lark/notification-card.ts';

export type NotifyFormAnswer = string | string[];
export type NotifyFormAction =
  | { key: string; type: 'submit_prompt'; label: string; conversationKind: 'resume_chat' | 'new_chat'; prompt?: { template: string } }
  | { key: string; type: 'open_url'; label: string; url: string }
  | ({ key: string; type: 'webhook'; label: string; includeForm: boolean } & NotifyWebhookDestination);
export interface NotifyFormField { key: string; label: string; type: 'input' | 'textarea' | 'select' | 'multi_select'; required: boolean; placeholder?: string; options?: Array<{ label: string; value: string }> }
export interface NotifyFormSchema { version: 1 | 2; submitLabel: string; fields: NotifyFormField[]; prompt?: { template: string }; actions: NotifyFormAction[] }

type NotifyFormCallbackAction = 'submit_weacon_notify_form' | 'trigger_weacon_notify_webhook';
export interface NotifyFormCardAction {
  action: NotifyFormCallbackAction;
  actionKey?: string;
  actionIndex?: number;
}
const NOTIFY_FORM_CALLBACK_ACTIONS: NotifyFormCallbackAction[] = [
  'submit_weacon_notify_form',
  'trigger_weacon_notify_webhook',
];

function callbackAction(action: NotifyFormAction): NotifyFormCallbackAction | null {
  if (action.type === 'submit_prompt') return 'submit_weacon_notify_form';
  if (action.type === 'webhook') return 'trigger_weacon_notify_webhook';
  return null;
}

export function notifyFormButtonName(action: NotifyFormAction, actionIndex: number): string | undefined {
  const callback = callbackAction(action);
  if (!callback) return undefined;
  const kind = action.type === 'webhook' ? 'webhook' : 'submit';
  return `weacon_notify_form_${kind}_index_${actionIndex}`;
}

export function parseNotifyFormCardAction(input: { name?: unknown; value?: unknown }): NotifyFormCardAction | null {
  const value = input.value && typeof input.value === 'object' && !Array.isArray(input.value)
    ? input.value as Record<string, unknown> : null;
  const valueAction = typeof value?.action === 'string' && NOTIFY_FORM_CALLBACK_ACTIONS.includes(value.action as NotifyFormCallbackAction)
    ? value.action as NotifyFormCallbackAction : null;
  const valueKey = typeof value?.actionKey === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value.actionKey)
    ? value.actionKey : null;
  const name = typeof input.name === 'string' ? input.name : '';
  let nameAction: NotifyFormCallbackAction | null = null;
  let nameKey: string | null = null;
  let nameIndex: number | null = null;
  const indexedName = /^weacon_notify_form_(submit|webhook)_index_([0-4])$/.exec(name);
  if (indexedName) {
    nameAction = indexedName[1] === 'webhook' ? 'trigger_weacon_notify_webhook' : 'submit_weacon_notify_form';
    nameIndex = Number(indexedName[2]);
  }
  for (const candidate of NOTIFY_FORM_CALLBACK_ACTIONS) {
    if (name === candidate) nameAction = candidate;
    else if (name.startsWith(`${candidate}__`)) {
      const suffix = name.slice(candidate.length + 2);
      if (/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(suffix)) {
        nameAction = candidate;
        nameKey = suffix;
      }
    }
  }
  if (valueAction && nameAction && valueAction !== nameAction) return null;
  if (valueKey && nameKey && valueKey !== nameKey) return null;
  const action = valueAction ?? nameAction;
  const actionKey = valueKey ?? nameKey;
  if (!action || (!actionKey && nameIndex == null)) return null;
  return { action, ...(actionKey ? { actionKey } : {}), ...(nameIndex == null ? {} : { actionIndex: nameIndex }) };
}

export function resolveNotifyFormCardAction(schema: NotifyFormSchema, identity: NotifyFormCardAction,
  expectedType: 'submit_prompt' | 'webhook'): NotifyFormAction | null {
  const expectedCallback: NotifyFormCallbackAction = expectedType === 'webhook'
    ? 'trigger_weacon_notify_webhook' : 'submit_weacon_notify_form';
  if (identity.action !== expectedCallback) return null;
  const indexed = identity.actionIndex === undefined ? undefined : schema.actions[identity.actionIndex];
  const keyed = identity.actionKey === undefined ? undefined : schema.actions.find((action) => action.key === identity.actionKey);
  if ((identity.actionIndex !== undefined && !indexed) || (identity.actionKey !== undefined && !keyed)) return null;
  if (indexed && keyed && indexed.key !== keyed.key) return null;
  const action = indexed ?? keyed;
  return action?.type === expectedType ? action : null;
}

function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`${name} is invalid`);
  return value.trim();
}

export function parseNotifyFormSchema(value: unknown): NotifyFormSchema {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('notification form must be an object');
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 32 * 1024) throw new Error('notification form exceeds 32 KiB');
  const input = value as Record<string, unknown>;
  if (![1, 2].includes(Number(input.version)) || !Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > 10) throw new Error('notification form schema is invalid');
  const seen = new Set<string>();
  const fields = input.fields.map((item, index): NotifyFormField => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`form field ${index + 1} is invalid`);
    const raw = item as Record<string, unknown>;
    const key = requiredText(raw.key, 'field key', 32);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) || seen.has(key)) throw new Error(`form field key ${key} is invalid or duplicated`);
    seen.add(key);
    const type = String(raw.type) as NotifyFormField['type'];
    if (!['input', 'textarea', 'select', 'multi_select'].includes(type)) throw new Error(`form field ${key} type is invalid`);
    if (raw.required !== undefined && typeof raw.required !== 'boolean') throw new Error(`form field ${key} required must be boolean`);
    if (raw.placeholder !== undefined && typeof raw.placeholder !== 'string') throw new Error(`form field ${key} placeholder must be a string`);
    if (type !== 'select' && type !== 'multi_select' && raw.options !== undefined) throw new Error(`form field ${key} must not define options`);
    let options: NotifyFormField['options'];
    if (type === 'select' || type === 'multi_select') {
      if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 20) throw new Error(`form field ${key} options are invalid`);
      const optionValues = new Set<string>();
      options = raw.options.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`form field ${key} option is invalid`);
        const option = item as Record<string, unknown>;
        const value = requiredText(option.value, 'option value', 120);
        if (optionValues.has(value)) throw new Error(`form field ${key} option values must be unique`);
        optionValues.add(value);
        return { label: requiredText(option.label, 'option label', 80), value };
      });
    }
    return { key, label: requiredText(raw.label, 'field label', 80), type, required: raw.required !== false,
      ...(typeof raw.placeholder === 'string' && raw.placeholder.trim() ? { placeholder: requiredText(raw.placeholder, 'placeholder', 120) } : {}),
      ...(options ? { options } : {}) };
  });
  const promptRaw = input.prompt;
  const prompt = promptRaw === undefined ? undefined : (() => {
    if (!promptRaw || typeof promptRaw !== 'object' || Array.isArray(promptRaw)) throw new Error('form prompt is invalid');
    const template = requiredText((promptRaw as Record<string, unknown>).template, 'prompt template', 4000);
    const placeholders = [...template.matchAll(/\{\{([^}]+)\}\}/g)];
    for (const placeholder of placeholders) {
      const match = /^([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)$/.exec(placeholder[1]);
      if (!match || !seen.has(match[1])) throw new Error(`prompt template placeholder is invalid: ${placeholder[1]}`);
    }
    return { template };
  })();
  const submitLabel = input.submitLabel === undefined ? '发送' : requiredText(input.submitLabel, 'submit label', 40);
  const actions: NotifyFormAction[] = Number(input.version) === 1
    ? [{ key: 'submit', type: 'submit_prompt', label: submitLabel, conversationKind: 'resume_chat', ...(prompt ? { prompt } : {}) }]
    : parseActions(input.actions, seen);
  return { version: Number(input.version) as 1 | 2, submitLabel, fields, ...(prompt ? { prompt } : {}), actions };
}

function parseActions(value: unknown, fieldKeys: Set<string>): NotifyFormAction[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) throw new Error('form actions must contain 1-5 items');
  const keys = new Set<string>();
  const actions = value.map((item): NotifyFormAction => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('form action is invalid');
    const raw = item as Record<string, unknown>;
    const key = requiredText(raw.key, 'action key', 32);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) || keys.has(key)) throw new Error(`form action key ${key} is invalid or duplicated`);
    keys.add(key);
    const label = requiredText(raw.label, 'action label', 40);
    if (raw.type === 'open_url') {
      const url = requiredText(raw.url, 'action url', 2000);
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(`form action ${key} URL must be HTTPS without credentials`);
      return { key, type: 'open_url', label, url };
    }
    if (raw.type === 'webhook') {
      if (raw.includeForm !== undefined && typeof raw.includeForm !== 'boolean') throw new Error(`form action ${key} includeForm must be boolean`);
      return { key, type: 'webhook', label, ...parseNotifyWebhookDestination(raw, fieldKeys), includeForm: raw.includeForm !== false };
    }
    if (raw.type !== 'submit_prompt') throw new Error(`form action ${key} type is unsupported`);
    const conversationKind = raw.conversationKind === undefined ? 'resume_chat' : String(raw.conversationKind);
    if (conversationKind !== 'resume_chat' && conversationKind !== 'new_chat') {
      throw new Error(`form action ${key} conversationKind must be resume_chat or new_chat`);
    }
    const prompt = raw.prompt === undefined ? undefined : (() => {
      if (!raw.prompt || typeof raw.prompt !== 'object' || Array.isArray(raw.prompt)) throw new Error(`form action ${key} prompt is invalid`);
      const template = requiredText((raw.prompt as Record<string, unknown>).template, 'action prompt template', 4000);
      for (const placeholder of template.matchAll(/\{\{([^}]+)\}\}/g)) {
        const match = /^([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)$/.exec(placeholder[1]);
        if (!match || !fieldKeys.has(match[1])) throw new Error(`action prompt placeholder is invalid: ${placeholder[1]}`);
      }
      return { template };
    })();
    return { key, type: 'submit_prompt', label, conversationKind, ...(prompt ? { prompt } : {}) };
  });
  return actions;
}

export function parseNotifyFormAnswers(raw: unknown, schema: NotifyFormSchema, options?: { skipRequired?: boolean }): Record<string, NotifyFormAnswer> | null {
  const skipRequired = options?.skipRequired === true;
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) return null;
  const input = (raw ?? {}) as Record<string, unknown>;
  if (Object.keys(input).some((key) => !schema.fields.some((field) => field.key === key))) return null;
  const answers: Record<string, NotifyFormAnswer> = {};
  for (const field of schema.fields) {
    const value = input[field.key];
    const treatOptional = skipRequired || !field.required;
    if (field.type === 'multi_select') {
      if ((value === undefined || (Array.isArray(value) && value.length === 0)) && treatOptional) continue;
      if (!Array.isArray(value) || value.length < 1 || value.length > 20 || value.some((item) => typeof item !== 'string')) return null;
      const allowed = new Set(field.options?.map((item) => item.value));
      if (value.some((item) => !allowed.has(item))) return null;
      answers[field.key] = value as string[];
    } else {
      if ((value === undefined || (typeof value === 'string' && !value.trim())) && treatOptional) continue;
      if (typeof value !== 'string' || !value.trim() || value.length > 1000) return null;
      if (field.type === 'select' && !field.options?.some((item) => item.value === value)) return null;
      answers[field.key] = value.trim();
    }
  }
  return answers;
}

function displayValue(field: NotifyFormField, value: NotifyFormAnswer | undefined): string {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values.map((item) => field.options?.find((option) => option.value === item)?.label ?? item).join('、');
}

export function renderNotifyFormPrompt(schema: NotifyFormSchema, answers: Record<string, NotifyFormAnswer>, actionKey?: string): string {
  const submit = schema.actions.find((action): action is Extract<NotifyFormAction, { type: 'submit_prompt' }> =>
    action.type === 'submit_prompt' && (!actionKey || action.key === actionKey));
  if (actionKey && !submit) throw new Error(`submit action ${actionKey} is unavailable`);
  const prompt = submit?.prompt ?? schema.prompt;
  if (!prompt) return schema.fields.map((field) => `${field.label}：${displayValue(field, answers[field.key])}`).join('\n').slice(0, 4000);
  const rendered = prompt.template.replace(/\{\{([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)\}\}/g, (_match, key: string, mode: string) => {
    const field = schema.fields.find((item) => item.key === key);
    if (!field) throw new Error(`prompt template references unknown field: ${key}`);
    return mode === 'label' ? displayValue(field, answers[key]) : (Array.isArray(answers[key]) ? answers[key].join(', ') : String(answers[key] ?? ''));
  });
  if (/\{\{[^}]+\}\}/.test(rendered)) throw new Error('prompt template contains an unsupported placeholder');
  return rendered.trim().slice(0, 4000) || '用户提交了表单。';
}

export function buildNotifyFormCard(input: { title: string; message: string; level: 'info' | 'success' | 'warning' | 'error'; devboxName: string; interactionId: string; schema: NotifyFormSchema; ui?: NotifyUi }): Record<string, unknown> {
  const elements = input.schema.fields.flatMap<Record<string, unknown>>((field) => {
    const selecting = field.type === 'select' || field.type === 'multi_select';
    const common = { name: field.key, required: false, width: 'fill', placeholder: { tag: 'plain_text', content: field.placeholder || `${selecting ? '请选择' : '请输入'}${field.label}` } };
    const control = selecting
      ? { tag: field.type === 'select' ? 'select_static' : 'multi_select_static', ...common,
        options: field.options?.map((option) => ({ text: { tag: 'plain_text', content: option.label }, value: option.value })) }
      : { tag: 'input', ...common, input_type: field.type === 'textarea' ? 'multiline_text' : 'text',
        ...(field.type === 'textarea' ? { rows: 3, auto_resize: true, max_rows: 8 } : {}), max_length: 1000 };
    return [{ tag: 'markdown', content: `**${field.label}**` }, control];
  });
  const actions = input.schema.actions.map((action, actionIndex): Record<string, unknown> => {
    if (action.type === 'open_url') return { tag: 'button', text: { tag: 'plain_text', content: action.label }, type: 'default', width: 'fill',
      behaviors: [{ type: 'open_url', default_url: action.url }] };
    const callback = callbackAction(action)!;
    return { tag: 'button', name: notifyFormButtonName(action, actionIndex), type: action.type === 'webhook' ? 'default' : 'primary_filled', width: 'fill', form_action_type: 'submit',
      text: { tag: 'plain_text', content: action.label }, value: { action: callback, interactionId: input.interactionId, actionKey: action.key } };
  });
  return { schema: '2.0', config: { update_multi: true, summary: { content: `Weacon · ${input.title}` } },
    header: buildNotificationHeader(input.title.slice(0, 20), input.level, input.ui),
    body: { direction: 'vertical', elements: [
      buildNotificationBody(input.message, input.ui), { tag: 'markdown', content: `来源：**${input.devboxName}**` }, { tag: 'hr' },
      { tag: 'form', name: 'weacon_notify_form', direction: 'vertical', elements: [...elements, ...actions] },
    ] } };
}

export function buildNotifyFormSubmittedCard(): Record<string, unknown> {
  return buildNotifyActionSucceededCard('✅ 表单内容已发送给 Agent，Weacon 对话正在处理。');
}

export function buildNotifyConversationDispatchedCard(input: {
  conversationKind: 'new_chat' | 'resume_chat';
  operatorOpenId: string;
  dispatchedChatId: string;
}): Record<string, unknown> {
  const created = input.conversationKind === 'new_chat';
  const title = created ? '对话已创建' : '对话已续聊';
  const message = `<at id=${input.operatorOpenId}></at> ${created ? '创建了一个新的 Weacon 对话' : '在已有 Weacon 对话中续聊'}\n\nWeacon Chat：\`${input.dispatchedChatId}\``;
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `Weacon · ${title}` } },
    header: { template: 'blue', title: { tag: 'plain_text', content: title } },
    body: { direction: 'vertical', elements: [
      { tag: 'markdown', content: message },
    ] },
  };
}

export function buildNotifyActionSucceededCard(message: string): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: 'Weacon · 发送成功' } },
    header: { template: 'green', title: { tag: 'plain_text', content: '发送成功' } },
    body: { direction: 'vertical', elements: [
      { tag: 'markdown', content: message },
    ] },
  };
}
