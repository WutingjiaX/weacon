import { appServerUserMessageIds } from './appServerUserMessageIds.mjs';

/** Route submission before completion menus; IME and repeats must never submit. */
export function resolveComposerSubmitIntent(event, expanded = false) {
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return 'compose';
  if (event.key !== 'Enter') return 'none';
  if (event.repeat) return 'ignore';
  if (event.metaKey || event.ctrlKey) return 'steer';
  return expanded || event.shiftKey ? 'newline' : 'send';
}

/** Match only native user identities, never text, user counts, or the run ID. */
export function nativeSteeringMessageIds(events) {
  const ids = new Set();
  for (const event of events) {
    if (event.stage === 'started' && event.payload?.native === true) {
      for (const id of [event.payload.nativeMessageId, event.payload.messageId]) {
        if (typeof id === 'string') ids.add(id);
      }
    }
    if (event.stage !== 'progress') continue;
    for (const raw of event.payload?.events ?? [event.payload?.event]) {
      if (!raw) continue;
      const item = raw.item ?? raw.params?.item;
      const user = raw.type === 'user' ? raw : ['userMessage', 'user_message'].includes(item?.type) ? item : null;
      if (!user) continue;
      for (const id of [user.uuid, raw.weaconMessageId, event.payload?.messageId, ...appServerUserMessageIds(user)]) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
  }
  return ids;
}

/** HTTP failures after dispatch stay ambiguous unless the server proves rejection. */
export function steeringDeliveryResponse(body, status, query = false) {
  if (['accepted', 'pending', 'unknown', 'rejected'].includes(body?.delivery)) return body;
  if (!query && [400, 401, 403, 404, 405, 409, 422, 429].includes(status)) {
    return { delivery: 'rejected', error: body?.error || '插入请求未发送，草稿已保留' };
  }
  return { delivery: 'unknown', error: body?.error || '接收状态待确认，请勿重复发送' };
}

/** Codex platform commands are not prompt input for an active turn. */
export function isCodexPlatformCommand(text) {
  return /^\s*\/(?:model|plan|goal|compact|review|stop|skills|new)(?:\s|$)/.test(text);
}
