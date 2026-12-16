import 'server-only';

import type { SessionIdentity } from '../auth';
import { requireDevboxOwner } from '../agents/access';
import { teamActorIds } from '../teams/http';
import { getTaskForViewer, type TaskRow } from './registry';

/** Resolve a task that the actor may manage: its creator or its physical DevBox owner. */
export async function getTaskForManager(identity: SessionIdentity, taskId: string): Promise<TaskRow | null> {
  const task = await getTaskForViewer(identity.ssoId, taskId);
  if (!task) return null;
  if (!teamActorIds(identity).includes(task.owner_sso_id)) {
    await requireDevboxOwner(task.agent_id, identity);
  }
  return task;
}
