import { createHash } from 'node:crypto';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { parseNotifyFormCardAction } from '../bot/notify-form';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function webhookClick(raw: unknown): unknown {
  const event = record(raw);
  const action = record(event?.action);
  if (!event || !action || parseNotifyFormCardAction(action)?.action !== 'trigger_weacon_notify_webhook') return raw;
  const header = record(event.header);
  const clickId = [header?.event_id, event.event_id, event.token].find((value) => typeof value === 'string' && value.length > 0);
  const form = record(action.form_value ?? action.formValue) ?? {};
  // Older callback surfaces omit event IDs/tokens. Changed form values must still be retryable.
  const identity = clickId === undefined
    ? ['form', Object.keys(form).sort().map((key) => [key, form[key]])]
    : ['click', clickId];
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const value = { ...record(action.value) };
  delete value.__weaconWebhookClick;
  return { ...event, action: { ...action,
    // Keep the hash first: SDK 1.73 truncates serialized button values to 128 characters.
    value: { __weaconWebhookClick: digest, ...value },
  } };
}

/**
 * SDK 1.73 keys card actions by button identity, omitting token and form values.
 * Isolate its private dispatcher boundary here until the SDK exposes an action-key hook.
 * Only notify-webhook callbacks are adapted; message and other card safety stays intact.
 */
export function installNotifyWebhookClickIdentity(channel: LarkChannel): void {
  const dispatcher = record(Reflect.get(channel, 'dispatcher'));
  if (!dispatcher || typeof dispatcher.register !== 'function') throw new Error('Unsupported Lark SDK: webhook click adapter requires its event dispatcher');
  const register = dispatcher.register as (handlers: Record<string, unknown>) => unknown;
  dispatcher.register = (handlers: Record<string, unknown>): unknown => {
    const handler = handlers['card.action.trigger'];
    if (typeof handler !== 'function') return register.call(dispatcher, handlers);
    const invoke = handler as (event: unknown) => unknown;
    return register.call(dispatcher, { ...handlers, 'card.action.trigger': (raw: unknown) => invoke(webhookClick(raw)) });
  };
}
