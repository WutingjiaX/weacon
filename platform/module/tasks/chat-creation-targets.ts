import 'server-only';
import type { SessionIdentity } from '../auth';
import { listAccessibleAgents } from '../agents/access';
import { canCreateTaskChat, TaskChatCreationError } from './create-task-chat';
import { listTasks } from './registry';

export const CHAT_CREATION_TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function chatCreationDevboxName(devbox: { agent_id: string; name: string | null; hostname: string | null }) {
  return devbox.name || devbox.hostname || devbox.agent_id;
}

export async function listChatCreationDevboxes(identity: SessionIdentity, devboxId?: string) {
  const agents = (await listAccessibleAgents(identity)).filter(agent => !devboxId || agent.agent_id === devboxId);
  if (devboxId && !agents.length) throw new TaskChatCreationError('目标 DevBox 不存在或无权使用', 404);
  return agents.map(agent => ({ devboxId: agent.agent_id, name: chatCreationDevboxName(agent), status: agent.status }));
}

export async function listChatCreationTasks(identity: SessionIdentity, devboxIds: string[]) {
  const tasks = await listTasks(identity.ssoId, devboxIds, false, true);
  return tasks.filter(canCreateTaskChat).map(task => ({ devboxId: task.agent_id, taskId: task.task_id, name: task.name }));
}
