import { PI_ATTRIBUTION_ENTRY } from './actions/message-attribution.js';

interface PiExtensionApi {
  on(event: 'message_end', handler: (event: { message: { role?: string } }) => void): void;
  appendEntry(customType: string, data: { messageId?: string; actionId?: string }): void;
}

/** Each Pi process submits one prompt. Pi persists message_end after extensions
 * run, so the user row's parentId points to this exact custom entry. Custom
 * entries are session metadata and are excluded from model context (unlike
 * sendMessage/custom_message). Neither prompt nor message content is changed.
 */
export default function registerMessageAttribution(pi: PiExtensionApi): void {
  const messageId = process.env.WEACON_CLIENT_MESSAGE_ID || undefined;
  const actionId = process.env.WEACON_PI_ACTION_ID || undefined;
  if (!messageId && !actionId) return;
  if (messageId && !/^[A-Za-z0-9_-]{1,160}$/.test(messageId)) return;
  let attributed = false;
  pi.on('message_end', (event) => {
    if (attributed || event.message.role !== 'user') return;
    pi.appendEntry(PI_ATTRIBUTION_ENTRY, { messageId, actionId });
    attributed = true;
  });
}
