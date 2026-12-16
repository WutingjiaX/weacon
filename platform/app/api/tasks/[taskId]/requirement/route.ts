import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, parseSession } from '@/module/auth';
import { getTaskForViewer } from '@/module/tasks/registry';
import { queryOneWeaconRow } from '@/module/rds';
import type { RequirementSummary } from '@/module/teams/types';
import type { RequirementAssociationField } from '@/module/team-collaboration-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A shared task exposes only its bound requirement, never the team's list or prompt. */
export async function GET(_req: Request, { params: routeParams }: { params: Promise<{ taskId: string }> }) {
  const params = await routeParams;
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const identity = token ? parseSession(token) : null;
  if (!identity) return NextResponse.json({ ok: false, error: '未登录' }, { status: 401 });
  try {
    const task = await getTaskForViewer(identity.ssoId, params.taskId);
    if (!task) return NextResponse.json({ ok: false, error: '任务不存在' }, { status: 404 });
    const requirement = task.requirement_id ? await queryOneWeaconRow<RequirementSummary>(
      `SELECT r.*, u.name AS owner_name, u.email AS owner_email,
              u.username AS owner_username, u.avatar AS owner_avatar,
              CASE WHEN ml.id IS NULL THEN NULL ELSE JSON_OBJECT(
                'url', ml.url, 'project_key', ml.project_key, 'project_simple_name', ml.project_simple_name,
                'work_item_type_key', ml.work_item_type_key, 'work_item_id', ml.work_item_id,
                'state_key', ml.state_key, 'created_at', ml.meego_created_at, 'updated_at', ml.meego_updated_at) END AS meego_source
         FROM weacon_requirements r
         LEFT JOIN weacon_users u ON u.sso_id = r.owner_sso_id
         LEFT JOIN weacon_requirement_meego_links ml ON ml.requirement_id = r.id
        WHERE r.id = ? AND r.deleted_at IS NULL`, [task.requirement_id],
    ) : null;
    const config = requirement ? await queryOneWeaconRow<{ requirement_association_fields: RequirementAssociationField[] }>(
      'SELECT requirement_association_fields FROM weacon_team_collaboration_configs WHERE team_id = ?', [requirement.team_id],
    ) : null;
    return NextResponse.json({ ok: true, requirement, fields: config?.requirement_association_fields ?? [], missing: Boolean(task.requirement_id && !requirement) });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
