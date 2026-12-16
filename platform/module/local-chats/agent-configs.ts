import 'server-only';

import type { SessionIdentity } from '../auth';
import { ensureUnifiedAgentStorage } from '../agent-configs/storage';
import type { AgentConfigScope } from '../agent-configs/types';
import { queryWeaconRows } from '../rds';
import { requireAgentChatSchema } from '../tasks/agent-chats';
import { DEFAULT_AGENT_PROVIDER, isChatProvider } from '../tasks/providers';
import { teamActorIds } from '../teams/http';

export async function listLocalAgentConfigCandidates(actor: SessionIdentity) {
  await requireAgentChatSchema();
  await ensureUnifiedAgentStorage();
  const actorIds = teamActorIds(actor);
  const slots = actorIds.map(() => '?').join(', ');
  const rows = await queryWeaconRows<{
    scope: AgentConfigScope;
    agentId: number;
    teamId: number | null;
    teamName: string | null;
    role: 'admin' | 'member' | 'observer' | null;
    name: string;
    defaultProvider: string;
  }>(
    `SELECT config.type AS scope, legacy.legacy_id AS agentId, team.id AS teamId, team.name AS teamName,
            membership.role, config.name, config.default_provider AS defaultProvider
       FROM weacon_agent_configs config
       JOIN weacon_agent_config_legacy_ids legacy ON legacy.agent_config_id = config.id AND legacy.legacy_type = config.type
       LEFT JOIN weacon_teams team ON config.type = 'team' AND config.team_id = team.id AND team.archived_at IS NULL
       LEFT JOIN weacon_team_members membership ON membership.id = (
         SELECT candidate.id FROM weacon_team_members candidate
          WHERE candidate.team_id = team.id AND candidate.user_id IN (${slots})
          ORDER BY FIELD(candidate.user_id, ${slots}) LIMIT 1
       )
      WHERE (config.type = 'personal' AND (config.owner_sso_id = ? OR EXISTS (
        SELECT 1 FROM weacon_agent_config_imports imported
         WHERE imported.agent_config_id = config.id AND imported.importer_sso_id = ?
      ))) OR (config.type = 'team' AND membership.role IN ('admin', 'member', 'observer'))
      ORDER BY config.type, team.name, team.id, config.name, config.id`,
    [...actorIds, ...actorIds, actor.ssoId, actor.ssoId],
  );
  return rows.map((row) => ({
    scope: row.scope,
    agentId: Number(row.agentId),
    ...(row.teamId == null ? {} : { teamId: Number(row.teamId), teamName: row.teamName }),
    name: row.name,
    defaultProvider: isChatProvider(row.defaultProvider) ? row.defaultProvider : DEFAULT_AGENT_PROVIDER,
    runnable: row.scope === 'personal' || row.role === 'admin' || row.role === 'member',
  }));
}
