import 'server-only';

import { queryWeaconRows, queryOneWeaconRow } from '../rds';
import { orcaDispatchSchemaAvailable } from '../rds/schema';
import { requireActiveTeamMember } from '../teams/service';
import { teamErrors } from '../teams/errors';
import type { RequirementSummary, RequirementViewTask } from '../teams/types';
import { outcomeSql } from './outcome';
import type { OrcaStatus, OrcaTurn } from './types';

export async function addOrcaCounts(teamId: number, requirements: RequirementSummary[]) {
  if (!requirements.length || !await orcaDispatchSchemaAvailable()) return requirements;
  const rows = await queryWeaconRows<{ requirement_id: number; total: number; active: number }>(
    `SELECT requirement_id, COUNT(DISTINCT conversation_id) AS total,
        MAX(status IN ('running','accepted') AND lease_until > UTC_TIMESTAMP(3)) AS active
       FROM weacon_orca_jobs WHERE team_id = ? AND requirement_id IS NOT NULL GROUP BY requirement_id`, [teamId]);
  const counts = new Map(rows.map(row => [Number(row.requirement_id), row]));
  return requirements.map(item => {
    const count = counts.get(Number(item.id));
    return !count ? item : { ...item, chat_count: Number(item.chat_count ?? 0) + Number(count.total),
      has_running_chat: !!item.has_running_chat || !!count.active };
  });
}

async function requireRead(teamId: number, requirementId: number, actor: string[]) {
  await requireActiveTeamMember(teamId, actor);
  if (!await queryOneWeaconRow('SELECT id FROM weacon_requirements WHERE team_id = ? AND id = ? AND deleted_at IS NULL',
    [teamId, requirementId])) throw teamErrors.notFound();
}

// Read-only projection for the requirement UI only. No fake DevBox, native Chat
// or worktree is inserted, and the general Task tree never receives these IDs.
export async function listOrcaConversations(teamId: number, requirementId: number, actor: string[]): Promise<RequirementViewTask[]> {
  if (!await orcaDispatchSchemaAvailable()) return [];
  await requireRead(teamId, requirementId, actor);
  const rows = await queryWeaconRows<{
    id: number; conversation_id: string; owner_sso_id: string; owner_name: string | null; owner_avatar: string | null;
    bot_name: string; device: string; status: OrcaStatus; title: string; created_at: Date;
  }>(`SELECT j.id, j.conversation_id, j.owner_sso_id, COALESCE(u.name,u.username) AS owner_name, u.avatar AS owner_avatar,
          j.bot_name, j.device, ${outcomeSql} AS status, LEFT(first_job.instruction, 90) AS title, first_job.created_at
       FROM weacon_orca_jobs j
       JOIN (SELECT MAX(id) AS id FROM weacon_orca_jobs WHERE team_id = ? AND requirement_id = ? GROUP BY conversation_id) latest
         ON j.id = latest.id
       JOIN weacon_orca_jobs first_job ON first_job.approval_id = j.conversation_id AND first_job.team_id = j.team_id
         AND first_job.requirement_id = j.requirement_id
       LEFT JOIN weacon_orca_receivers r ON r.connector_id = j.connector_id
       LEFT JOIN weacon_users u ON u.sso_id = j.owner_sso_id
      WHERE j.team_id = ? AND j.requirement_id = ? ORDER BY j.id DESC`, [teamId, requirementId, teamId, requirementId]);
  return rows.map(row => {
    const id = 'orca-' + row.conversation_id;
    const created = new Date(row.created_at).toISOString();
    const running = row.status === 'running' || row.status === 'accepted';
    return {
      task_id: id, requirement_id: requirementId, agent_id: '', owner_sso_id: row.owner_sso_id,
      owner_name: row.owner_name, owner_avatar: row.owner_avatar, owner_email: null, owner_username: null,
      name: `Orca Bot · ${row.bot_name} · ${row.device}`, description: null, repos: [], status: row.status,
      workspace_kind: 'orca', created_at: created,
      chats: [{
        chat_id: id, task_id: id, title: row.title.replace(/\s+/g, ' '), provider: 'orca',
        chat_kind: 'orca-chat', session_id: null, settings_json: null, created_at: created, can_continue: false,
        status: row.status === 'replied' ? 'in_review' : running ? 'in_progress' : row.status === 'queued' ? null : 'blocked',
        running, run_state: running ? 'running' : 'idle', orca: { status: row.status, revision: row.id + ':' + row.status },
        inquiry_source_sso_id: null, inquiry_source_name: null, inquiry_source_email: null, inquiry_source_avatar: null,
        inquiry_target_sso_id: null, inquiry_target_name: null, inquiry_target_email: null, inquiry_target_avatar: null,
      }],
    };
  });
}

export async function orcaHistory(teamId: number, requirementId: number, actor: string[], chatId: string) {
  if (!/^orca-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(chatId) || !await orcaDispatchSchemaAvailable()) {
    throw teamErrors.notFound();
  }
  await requireRead(teamId, requirementId, actor);
  const turns = await queryWeaconRows<OrcaTurn>(
    `SELECT j.approval_id AS id, COALESCE(u.name,u.username,j.actor_sso_id) AS actor,
        j.instruction, j.reply, j.result_code AS code, ${outcomeSql} AS status, j.created_at AS createdAt
       FROM weacon_orca_jobs j LEFT JOIN weacon_orca_receivers r ON r.connector_id = j.connector_id
       LEFT JOIN weacon_users u ON u.sso_id = j.actor_sso_id
      WHERE j.team_id = ? AND j.requirement_id = ? AND j.conversation_id = ? ORDER BY j.id`,
    [teamId, requirementId, chatId.slice(5)]);
  if (!turns.length) throw teamErrors.notFound();
  return turns;
}
