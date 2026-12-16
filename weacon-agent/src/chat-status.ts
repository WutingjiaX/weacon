import type { Command } from 'commander';
import { getAgentId } from './identity.js';
import type { TaskContext } from './task-context.js';

export const CHAT_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked'] as const;
export type ChatStatus = typeof CHAT_STATUSES[number];

export class ChatStatusRequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'ChatStatusRequestError';
  }
}

export function validateChatStatusInput(value: unknown): { chatId: string; status: ChatStatus } {
  const body = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
  const status = CHAT_STATUSES.find((item) => item === body.status);
  if (!chatId || chatId.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(chatId)) {
    throw new ChatStatusRequestError(400, 'chatId must be a valid Weacon Chat ID');
  }
  if (!status) throw new ChatStatusRequestError(400, `status must be one of: ${CHAT_STATUSES.join(', ')}`);
  return { chatId, status };
}

async function resultOf(response: Response): Promise<{ ok: true; chatId: string; status: ChatStatus }> {
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || result?.ok !== true) {
    throw new ChatStatusRequestError(response.ok ? 502 : response.status,
      typeof result?.error === 'string' ? result.error : `chat status update failed (HTTP ${response.status})`);
  }
  const input = validateChatStatusInput(result);
  return { ok: true, ...input };
}

export async function updateChatStatusForContext(context: TaskContext, input: ReturnType<typeof validateChatStatusInput>) {
  const { chatId, status } = validateChatStatusInput(input);
  if (context.chatId && context.chatId !== chatId) {
    throw new ChatStatusRequestError(403, 'target Chat does not match the current chat context');
  }
  const weaconUrl = process.env.WEACON_URL;
  const auth = process.env.WEACON_AUTH;
  if (!weaconUrl || !auth) throw new ChatStatusRequestError(503, 'weacon-agent is not connected to Weacon Platform');
  return resultOf(await fetch(`${weaconUrl.replace(/\/+$/, '')}/api/agents/chats/${encodeURIComponent(chatId)}/status`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: getAgentId(), taskId: context.taskId, provider: context.provider, status }),
    signal: AbortSignal.timeout(15_000),
  }));
}

export function registerChatStatusCommand(program: Command): void {
  program.command('chat').description('manage Weacon Chats')
    .command('status').description('explicitly update the business workflow status of a Chat')
    .requiredOption('--chat-id <id>', 'Weacon Chat ID from trusted platform chat context')
    .requiredOption('--status <status>', CHAT_STATUSES.join(' | '))
    .option('--json', 'print machine-readable output')
    .action(async (opts: { chatId: string; status: string; json?: boolean }) => {
      const input = validateChatStatusInput(opts);
      const localUrl = process.env.WEACON_AGENT_LOCAL_URL;
      const token = process.env.WEACON_TASK_CONTEXT_TOKEN;
      if (!localUrl || !token) throw new Error('chat status must run inside a Weacon Task chat');
      const result = await resultOf(await fetch(`${localUrl.replace(/\/+$/, '')}/internal/chat-status`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(20_000),
      }));
      if (opts.json) console.log(JSON.stringify(result));
      else console.log(`Chat ${result.chatId}: ${result.status}`);
    });
}
