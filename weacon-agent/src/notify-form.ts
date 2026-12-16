import { parseNotifyWebhookDestination, type NotifyWebhookDestination } from './notify-webhook-config.js';

export type NotifyFormField = {
  key: string;
  label: string;
  type: 'input' | 'textarea' | 'select' | 'multi_select';
  required?: boolean;
  placeholder?: string;
  options?: Array<{ label: string; value: string }>;
};

export type NotifyConversationKind = 'resume_chat' | 'new_chat';
export type NotifyFormAction =
  | { key: string; type: 'submit_prompt'; label: string; conversationKind: NotifyConversationKind; prompt?: { template: string } }
  | { key: string; type: 'open_url'; label: string; url: string }
  | ({ key: string; type: 'webhook'; label: string; includeForm: boolean } & NotifyWebhookDestination);

export interface NotifyFormSchema {
  version: 1 | 2;
  submitLabel?: string;
  fields: NotifyFormField[];
  prompt?: { template: string };
  actions?: NotifyFormAction[];
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new Error(`${name} must contain 1-${max} characters`);
  }
  return value.trim();
}

export function parseNotifyFormJson(raw: string): NotifyFormSchema {
  if (Buffer.byteLength(raw, 'utf8') > 32 * 1024) throw new Error('--form-json must not exceed 32 KiB');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('--form-json must be valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('--form-json must be a JSON object');
  const form = value as Record<string, unknown>;
  if (![1, 2].includes(Number(form.version))) throw new Error('--form-json version must be 1 or 2');
  if (!Array.isArray(form.fields) || form.fields.length < 1 || form.fields.length > 10) {
    throw new Error('--form-json fields must contain 1-10 items');
  }
  const keys = new Set<string>();
  const fields = form.fields.map((rawField, index) => {
    if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) throw new Error(`field ${index + 1} must be an object`);
    const field = rawField as Record<string, unknown>;
    const key = text(field.key, `field ${index + 1} key`, 32);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) throw new Error(`field ${index + 1} key is invalid`);
    if (keys.has(key)) throw new Error(`duplicate form field key: ${key}`);
    keys.add(key);
    const type = field.type;
    if (!['input', 'textarea', 'select', 'multi_select'].includes(String(type))) throw new Error(`field ${key} has unsupported type`);
    if (field.required !== undefined && typeof field.required !== 'boolean') throw new Error(`field ${key} required must be boolean`);
    if (field.placeholder !== undefined && typeof field.placeholder !== 'string') throw new Error(`field ${key} placeholder must be a string`);
    const options = field.options;
    if (type !== 'select' && type !== 'multi_select' && options !== undefined) throw new Error(`field ${key} must not define options`);
    if ((type === 'select' || type === 'multi_select') && (!Array.isArray(options) || options.length < 1 || options.length > 20)) {
      throw new Error(`field ${key} options must contain 1-20 items`);
    }
    return {
      key,
      label: text(field.label, `field ${key} label`, 80),
      type: type as NotifyFormField['type'],
      required: field.required !== false,
      ...(typeof field.placeholder === 'string' && field.placeholder.trim()
        ? { placeholder: text(field.placeholder, `field ${key} placeholder`, 120) } : {}),
      ...(Array.isArray(options) ? { options: (() => {
        const optionValues = new Set<string>();
        return options.map((rawOption, optionIndex) => {
        if (!rawOption || typeof rawOption !== 'object' || Array.isArray(rawOption)) throw new Error(`field ${key} option ${optionIndex + 1} must be an object`);
        const option = rawOption as Record<string, unknown>;
        const value = text(option.value, `field ${key} option value`, 120);
        if (optionValues.has(value)) throw new Error(`field ${key} option values must be unique`);
        optionValues.add(value);
        return { label: text(option.label, `field ${key} option label`, 80), value };
      }); })() } : {}),
    };
  });
  if (form.prompt !== undefined) {
    if (!form.prompt || typeof form.prompt !== 'object' || Array.isArray(form.prompt)) throw new Error('prompt must be an object');
    const template = text((form.prompt as Record<string, unknown>).template, 'prompt.template', 4000);
    for (const placeholder of template.matchAll(/\{\{([^}]+)\}\}/g)) {
      const match = /^([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)$/.exec(placeholder[1]);
      if (!match || !keys.has(match[1])) throw new Error(`prompt template placeholder is invalid: ${placeholder[1]}`);
    }
  }
  let actions: NotifyFormAction[] | undefined;
  if (Number(form.version) === 2) {
    if (!Array.isArray(form.actions) || form.actions.length < 1 || form.actions.length > 5) throw new Error('actions must contain 1-5 items');
    const actionKeys = new Set<string>();
    actions = form.actions.map((rawAction) => {
      if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) throw new Error('action must be an object');
      const action = rawAction as Record<string, unknown>;
      const key = text(action.key, 'action key', 32);
      if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) || actionKeys.has(key)) throw new Error(`action key ${key} is invalid or duplicated`);
      actionKeys.add(key);
      const label = text(action.label, 'action label', 40);
      if (action.type === 'open_url') {
        const url = text(action.url, 'action url', 2000);
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(`action ${key} URL must be HTTPS without credentials`);
        return { key, type: 'open_url', label, url };
      }
      if (action.type === 'webhook') {
        if (action.includeForm !== undefined && typeof action.includeForm !== 'boolean') throw new Error(`action ${key} includeForm must be boolean`);
        return { key, type: 'webhook', label, ...parseNotifyWebhookDestination(action, keys), includeForm: action.includeForm !== false };
      }
      if (action.type !== 'submit_prompt') throw new Error(`action ${key} type is unsupported`);
      const rawConversationKind = action.conversationKind === undefined ? 'resume_chat' : String(action.conversationKind);
      if (!['resume_chat', 'new_chat'].includes(rawConversationKind)) {
        throw new Error(`action ${key} conversationKind must be resume_chat or new_chat`);
      }
      const conversationKind = rawConversationKind as NotifyConversationKind;
      const prompt = action.prompt === undefined ? undefined : (() => {
        if (!action.prompt || typeof action.prompt !== 'object' || Array.isArray(action.prompt)) throw new Error(`action ${key} prompt is invalid`);
        const template = text((action.prompt as Record<string, unknown>).template, 'action prompt template', 4000);
        for (const placeholder of template.matchAll(/\{\{([^}]+)\}\}/g)) {
          const match = /^([A-Za-z][A-Za-z0-9_]{0,31})\.(value|label)$/.exec(placeholder[1]);
          if (!match || !keys.has(match[1])) throw new Error(`action prompt placeholder is invalid: ${placeholder[1]}`);
        }
        return { template };
      })();
      return { key, type: 'submit_prompt', label, conversationKind, ...(prompt ? { prompt } : {}) };
    });
  }
  return {
    version: Number(form.version) as 1 | 2,
    fields,
    ...(form.submitLabel === undefined ? {} : { submitLabel: text(form.submitLabel, 'submitLabel', 40) }),
    ...(form.prompt === undefined ? {} : { prompt: { template: text((form.prompt as Record<string, unknown>).template, 'prompt.template', 4000) } }),
    ...(actions ? { actions } : {}),
  };
}
