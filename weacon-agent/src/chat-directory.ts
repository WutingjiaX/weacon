import { ChatOperationError } from './chat-operations.js';
import { getAgentId } from './identity.js';

export async function requestChatDirectory(selector: unknown) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) {
    throw new ChatOperationError(400, 'invalid Weacon directory selector');
  }
  return requestChatPluginOperation({ operation: 'directory', selector });
}

export async function requestChatPluginOperation(input: Record<string, unknown>) {
  const weaconUrl = process.env.WEACON_URL?.replace(/\/+$/, '');
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new ChatOperationError(503, 'weacon-agent is not connected to Weacon Platform');
  try {
    const response = await fetch(`${weaconUrl}/api/agents/chats/operations`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, agentId: getAgentId() }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = await response.json() as Record<string, unknown> & { items?: Array<Record<string, unknown>> };
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid directory response');
    if (response.ok && body.ok === true) {
      if (input.operation === 'directory' && !Array.isArray(body.items)) throw new Error('directory items missing');
      for (const item of Array.isArray(body.items) ? body.items : [body]) {
        if (typeof item.taskId !== 'string') continue;
        const query = new URLSearchParams({ task: item.taskId });
        if (input.operation !== 'directory') item.taskUrl = `${weaconUrl}/tasks?${query}`;
        if (typeof item.chatId === 'string') {
          query.set('chat', item.chatId);
          item.chatUrl = `${weaconUrl}/tasks?${query}`;
        }
      }
    }
    return { statusCode: response.status, body };
  } catch {
    throw new ChatOperationError(502, 'Weacon Platform plugin request unavailable');
  }
}
