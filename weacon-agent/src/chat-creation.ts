import { ChatOperationError, type ChatOperationResponse } from './chat-operations.js';
import type { ChatCreationContext } from './chat-creation-context.js';
import { getAgentId } from './identity.js';
import { isTaskContextProvider, type TaskContextProvider } from './task-context.js';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export type ChatCreationOperation = 'create' | 'targets' | 'create-receipt';
type AgentRef = { scope: 'personal'; agentId: number } | { scope: 'team'; agentId: number; teamId: number };
type ChatSelection = { provider?: TaskContextProvider; agentRef?: never } | { agentRef: AgentRef; provider?: never };
type Input = ({ operation: 'create'; task?: string; devboxId?: string; title?: string; requestId: string } & ChatSelection)
  | { operation: 'targets'; devboxId?: string }
  | { operation: 'create-receipt'; requestId: string };
type Source = { sourceContext: Pick<ChatCreationContext, 'taskId' | 'chatId' | 'provider'> }
  | { sourceTurn: ChatCreationContext };

export function isChatCreationRequest(value: unknown): boolean {
  const operation = value && typeof value === 'object' ? (value as Record<string, unknown>).operation : undefined;
  return operation === 'create' || operation === 'targets' || operation === 'create-receipt';
}

function isPositiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validateAgentRef(value: unknown): AgentRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChatOperationError(400, 'invalid Weacon Agent reference');
  }
  const ref = value as Record<string, unknown>;
  const { scope, agentId, teamId } = ref;
  if (Object.keys(ref).some(key => key !== 'scope' && key !== 'agentId' && key !== 'teamId')) {
    throw new ChatOperationError(400, 'unknown Weacon Agent reference field');
  }
  if (!isPositiveId(agentId)) throw new ChatOperationError(400, '--agent-id must be a positive integer');
  if (scope === 'personal' && teamId === undefined) return { scope, agentId };
  if (scope === 'team' && isPositiveId(teamId)) return { scope, agentId, teamId };
  throw new ChatOperationError(400, 'choose --scope personal without --team-id or --scope team with a positive --team-id');
}

export function validateChatCreationInput(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatOperationError(400, 'invalid chat creation request');
  const body = value as Record<string, unknown>;
  const { operation, devboxId, requestId, task, provider, agentRef, title } = body;
  const allowed = operation === 'create' ? ['task', 'devboxId', 'provider', 'agentRef', 'title', 'requestId']
    : operation === 'targets' ? ['devboxId'] : ['requestId'];
  if (Object.keys(body).some(key => key !== 'operation' && !allowed.includes(key))) throw new ChatOperationError(400, 'unknown chat creation field');
  if (devboxId !== undefined && (typeof devboxId !== 'string' || !ID.test(devboxId))) throw new ChatOperationError(400, 'invalid target DevBox ID');
  if (operation === 'targets') return { operation, devboxId };
  if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new ChatOperationError(400, 'requestId must be a UUID');
  if (operation === 'create-receipt') return { operation, requestId: requestId.toLowerCase() };
  if (operation !== 'create') throw new ChatOperationError(400, 'invalid chat creation operation');
  if (task !== undefined && (typeof task !== 'string' || !task.trim() || task.length > 8192)) throw new ChatOperationError(400, 'invalid target Task');
  if (provider !== undefined && agentRef !== undefined) throw new ChatOperationError(400, '--provider cannot be combined with --agent-id');
  if (provider !== undefined && !isTaskContextProvider(provider)) throw new ChatOperationError(400, 'invalid chat provider');
  if (title !== undefined && (typeof title !== 'string' || [...title.trim()].length > 255)) throw new ChatOperationError(400, 'chat title must be at most 255 characters');
  const common = { operation: 'create' as const, task: task?.trim(), devboxId, title: title?.trim() || undefined, requestId: requestId.toLowerCase() };
  return agentRef === undefined ? { ...common, provider } : { ...common, agentRef: validateAgentRef(agentRef) };
}

export function resolveTaskTarget(target: string, weaconUrl: string): string {
  if (ID.test(target)) return target;
  let url: URL;
  let platform: URL;
  try { url = new URL(target); platform = new URL(weaconUrl); }
  catch { throw new ChatOperationError(400, '--task must be a Task ID or a Weacon Task URL'); }
  const base = platform.pathname.replace(/\/+$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== platform.origin || url.username || url.password
    || ![`${base}/tasks`, `${base}/requirements`].includes(url.pathname.replace(/\/+$/, ''))) {
    throw new ChatOperationError(400, 'Task URL must belong to the connected Weacon Platform and base path');
  }
  const ids = url.searchParams.getAll('task');
  if (ids.length !== 1 || !ID.test(ids[0])) throw new ChatOperationError(400, 'Task URL must contain one valid task parameter');
  return ids[0];
}

export async function requestChatCreation(input: Input, source?: Source): Promise<ChatOperationResponse> {
  const weaconUrl = process.env.WEACON_URL?.replace(/\/+$/, '');
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new ChatOperationError(503, 'weacon-agent is not connected to Weacon Platform');
  let request: object = input;
  if (input.operation === 'create') {
    const context = source && ('sourceContext' in source ? source.sourceContext : source.sourceTurn);
    const { task, provider: specifiedProvider, ...fields } = input;
    const taskId = task ? resolveTaskTarget(task, weaconUrl) : context?.taskId;
    if (fields.agentRef) {
      if (!taskId) throw new ChatOperationError(400, 'host usage with --agent-id requires --task');
      request = { ...fields, taskId };
    } else {
      const provider = specifiedProvider ?? context?.provider;
      if (!taskId || !provider) throw new ChatOperationError(400, 'host usage requires both --task and --provider');
      request = { ...fields, taskId, provider };
    }
  }
  const requestId = 'requestId' in input ? input.requestId : undefined;
  try {
    const response = await fetch(`${weaconUrl}/api/agents/chats/operations`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, agentId: getAgentId(), ...source }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json() as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid Platform response');
    if (input.operation === 'create' && response.status >= 500) body.status = 'unknown';
    if (response.ok && body.ok === true && input.operation !== 'targets') {
      if (typeof body.taskId !== 'string' || !ID.test(body.taskId) || typeof body.chatId !== 'string' || !ID.test(body.chatId)) {
        throw new Error('invalid Chat creation receipt');
      }
      const query = new URLSearchParams({ task: body.taskId, chat: body.chatId });
      body.chatUrl = `${weaconUrl}/tasks?${query}`;
    }
    if (requestId) body.requestId = requestId;
    return { statusCode: response.status, body };
  } catch {
    return { statusCode: 502, body: { ok: false, status: input.operation === 'create' ? 'unknown' : 'unavailable',
      error: input.operation === 'create' ? 'Weacon Platform response unavailable; query the creation receipt before retrying' : 'Weacon Platform response unavailable',
      ...(requestId ? { requestId } : {}) } };
  }
}
