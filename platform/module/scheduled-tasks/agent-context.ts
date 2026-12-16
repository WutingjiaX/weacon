import 'server-only';

import type { SessionIdentity } from '../auth';
import { getUserBySsoId } from '../auth/users';
import { getAgent, type AgentRow } from '../agents/registry';
import { authenticateBoundAgent } from '../devbox/keys';
import { isChatProvider, type ChatProvider } from '../tasks/providers';
import { getTask } from '../tasks/registry';

export class AgentScheduleAccessError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404, message: string) {
    super(message);
    this.name = 'AgentScheduleAccessError';
  }
}

export interface AgentScheduleContext {
  agent: AgentRow;
  agentId: string;
  taskId: string;
  provider: ChatProvider;
  ownerSsoId: string;
  identity: SessionIdentity;
}

export async function authorizeAgentScheduleContext(
  req: Request,
  input: Record<string, unknown>,
): Promise<AgentScheduleContext> {
  const authorization = req.headers.get('authorization') ?? '';
  const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : '';
  const agentId = String(input.agentId ?? '').trim();
  const taskId = String(input.taskId ?? '').trim();
  const provider = isChatProvider(input.provider) ? input.provider : null;
  if (!bearer || !agentId) throw new AgentScheduleAccessError(401, 'missing agent credential');
  if (!taskId || !provider) throw new AgentScheduleAccessError(400, 'missing task context');

  const agent = await getAgent(agentId);
  if (!agent) throw new AgentScheduleAccessError(404, 'agent not found');
  const authenticated = await authenticateBoundAgent(bearer, agentId, agent.device_type);
  if (!authenticated.ok || !authenticated.ownerSsoId || agent.owner_sso_id !== authenticated.ownerSsoId) {
    throw new AgentScheduleAccessError(401, 'invalid agent credential');
  }
  const task = await getTask(authenticated.ownerSsoId, taskId);
  if (!task || task.agent_id !== agentId) {
    throw new AgentScheduleAccessError(403, 'task does not belong to this DevBox owner');
  }
  const user = await getUserBySsoId(authenticated.ownerSsoId);
  return {
    agent,
    agentId,
    taskId,
    provider,
    ownerSsoId: authenticated.ownerSsoId,
    identity: {
      ssoId: authenticated.ownerSsoId,
      username: user?.username ?? '',
      email: user?.email ?? '',
    },
  };
}
