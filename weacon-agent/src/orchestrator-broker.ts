import type { ChatCreationContext } from './chat-creation-context.js';
import { ChatOperationError, type ChatOperationResponse } from './chat-operations.js';
import { getAgentId } from './identity.js';

export async function forwardOrchestrator(value: unknown, source: ChatCreationContext | 'host'): Promise<ChatOperationResponse> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatOperationError(400, 'invalid Orchestrator request');
  const { teamId, input } = value as Record<string, unknown>;
  const weaconUrl = process.env.WEACON_URL?.replace(/\/+$/, '');
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new ChatOperationError(503, 'weacon-agent is not connected to Weacon Platform');
  const response = await fetch(`${weaconUrl}/api/agents/orchestrator`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: getAgentId(), teamId, input,
      ...(source === 'host' ? { sourceKind: 'host' } : { sourceTurn: source }) }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json() as Record<string, unknown>;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ChatOperationError(502, 'invalid Orchestrator response');
  if (typeof body.chatUrl === 'string' && body.chatUrl.startsWith('/tasks?')) body.chatUrl = weaconUrl + body.chatUrl;
  if (typeof body.requirementUrl === 'string' && body.requirementUrl.startsWith('/requirements?')) body.requirementUrl = weaconUrl + body.requirementUrl;
  return { statusCode: response.status, body };
}
