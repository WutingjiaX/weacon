import 'server-only';

import { executeWeacon, queryWeaconRows, queryOneWeaconRow, withWeaconTransaction } from '../rds';
import { agentTaskDispatchSchemaAvailable, ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams/errors';
import type { TeamActorId } from '../teams/service';
import type {
  RepositoryTemplate,
  RepositoryTemplateInput,
  RepositoryTemplateRepo,
  RepositoryTemplateRepoInput,
  ResolvedRepositoryTemplateRepo,
} from './types';
import { REPOSITORY_TEMPLATE_REPO_LIMIT } from './types';

// Expand phase: keep the legacy physical table authoritative while old and new
// Platform releases may run together. A later contract migration can recopy,
// switch this module to weacon_repository_templates, then remove old storage.

function actorIds(actor: TeamActorId): string[] {
  const values = typeof actor === 'string' ? [actor] : actor;
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function requireAccess(teamId: number, actor: TeamActorId, write = false): Promise<void> {
  const ids = actorIds(actor);
  if (!ids.length) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  const placeholders = ids.map(() => '?').join(',');
  const access = await queryOneWeaconRow<{ archived_at: string | null; role: string | null }>(
    `SELECT t.archived_at,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${placeholders})
              ORDER BY FIELD(tm.user_id, ${placeholders}) LIMIT 1) AS role
       FROM weacon_teams t WHERE t.id = ?`,
    [...ids, ...ids, teamId],
  );
  if (!access) throw new TeamError('团队不存在', 404, 'TEAM_NOT_FOUND');
  if (!access.role) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  if (access.archived_at) throw new TeamError('团队已归档', 409, 'TEAM_ARCHIVED');
  if (write && access.role === 'observer') {
    throw new TeamError('团队观察者只能查看仓库模板', 403, 'REPOSITORY_TEMPLATE_READ_ONLY');
  }
}

function normalizeTemplate(row: RepositoryTemplate): RepositoryTemplate {
  return {
    ...row,
    repo_config: parseRepoConfig(row.repo_config),
  };
}

function parseRepoConfig(value: RepositoryTemplateRepo[] | string): RepositoryTemplateRepo[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item): RepositoryTemplateRepo[] => {
    if (!item || typeof item !== 'object') return [];
    const repo = item as Record<string, unknown>;
    return [{
      gitUrl: typeof repo.gitUrl === 'string' ? repo.gitUrl : '',
      branch: typeof repo.branch === 'string' ? repo.branch : '',
      targetPath: typeof repo.targetPath === 'string' ? repo.targetPath : '',
    }];
  });
}

function normalizeText(input: RepositoryTemplateInput): { name: string; description: string | null } {
  const name = input.name.trim();
  const description = input.description?.trim() || null;
  if (!name || [...name].length > 128) {
    throw new TeamError('模板名称需为 1-128 字符', 400, 'INVALID_REPOSITORY_TEMPLATE_NAME');
  }
  if (description && [...description].length > 2000) {
    throw new TeamError('模板描述不能超过 2000 字符', 400, 'INVALID_REPOSITORY_TEMPLATE_DESCRIPTION');
  }
  return { name, description };
}

function safeRelative(value: string, label: string): string {
  const normalized = value.trim().replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new TeamError(`${label} 必须是相对路径`, 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
  }
  const parts = normalized.replace(/^\.\//, '').split('/');
  if (parts.includes('..')) {
    throw new TeamError(`${label} 不能越过任务目录`, 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
  }
  return `./${parts.filter((part) => part && part !== '.').join('/') || '.'}`;
}

function normalizeRepos(input: RepositoryTemplateRepoInput): RepositoryTemplateRepo[] {
  if (!Array.isArray(input.repos) || input.repos.length > REPOSITORY_TEMPLATE_REPO_LIMIT) {
    throw new TeamError(
      `仓库模板最多配置 ${REPOSITORY_TEMPLATE_REPO_LIMIT} 个仓库`,
      400,
      'INVALID_REPOSITORY_TEMPLATE_REPOS',
    );
  }
  const gitUrls = new Set<string>();
  return input.repos.map((value) => {
    if (!value || typeof value !== 'object') {
      throw new TeamError('仓库配置格式非法', 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
    }
    const repo = value as Partial<RepositoryTemplateRepo>;
    if (
      typeof repo.gitUrl !== 'string'
      || typeof repo.branch !== 'string'
      || typeof repo.targetPath !== 'string'
    ) {
      throw new TeamError('仓库配置需包含 Git URL、base branch 和 target path', 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
    }
    const gitUrl = repo.gitUrl.trim();
    const branch = repo.branch.trim();
    if (!gitUrl || gitUrl.length > 1024 || gitUrls.has(gitUrl) || !branch || branch.length > 255) {
      throw new TeamError('Git URL 或 base 分支无效或重复', 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
    }
    const name = repositoryName(gitUrl);
    if (!name || name.length > 255) {
      throw new TeamError('无法从 Git URL 识别仓库名称', 400, 'INVALID_REPOSITORY_TEMPLATE_REPOS');
    }
    gitUrls.add(gitUrl);
    return { gitUrl, branch, targetPath: safeRelative(repo.targetPath || `./${name}`, `${name} target path`) };
  });
}

export async function listRepositoryTemplates(teamId: number, actor: TeamActorId) {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  const rows = await queryWeaconRows<RepositoryTemplate>(
    'SELECT * FROM weacon_requirement_templates WHERE team_id = ? ORDER BY updated_at DESC, id DESC',
    [teamId],
  );
  return rows.map(normalizeTemplate);
}

export async function createRepositoryTemplate(
  teamId: number,
  actor: TeamActorId,
  input: RepositoryTemplateInput,
) {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const value = normalizeText(input);
  const result = await executeWeacon(
    `INSERT INTO weacon_requirement_templates
       (team_id, created_by, name, description, repo_config) VALUES (?, ?, ?, ?, JSON_ARRAY())`,
    [teamId, actorIds(actor)[0], value.name, value.description],
  );
  const row = await queryOneWeaconRow<RepositoryTemplate>(
    'SELECT * FROM weacon_requirement_templates WHERE id = ? AND team_id = ?',
    [result.insertId, teamId],
  );
  if (!row) throw new Error('仓库模板创建后读取失败');
  return normalizeTemplate(row);
}

export async function deleteRepositoryTemplate(
  teamId: number,
  templateId: number,
  actor: TeamActorId,
): Promise<void> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  await withWeaconTransaction(async (transaction) => {
    const template = await transaction.queryOne<{ id: number }>(
      'SELECT id FROM weacon_requirement_templates WHERE id = ? AND team_id = ? FOR UPDATE',
      [templateId, teamId],
    );
    if (!template) throw new TeamError('仓库模板不存在', 404, 'REPOSITORY_TEMPLATE_NOT_FOUND');

    // Bot configuration writers lock the template before saving a new binding.
    const bot = await transaction.queryOne<{ id: number }>(
      'SELECT id FROM weacon_user_bots WHERE repository_template_id = ? LIMIT 1',
      [templateId],
    );
    if (bot) throw new TeamError('仓库模板正被机器人使用，请先在机器人配置中解除绑定', 409, 'REPOSITORY_TEMPLATE_IN_USE');
    if (await agentTaskDispatchSchemaAvailable(transaction)) {
      const agent = await transaction.queryOne('SELECT id FROM weacon_agent_configs WHERE repository_template_id = ? LIMIT 1', [templateId]);
      if (agent) throw new TeamError('仓库模板正被 Agent 使用，请先在 Agent 管理中解除绑定', 409, 'REPOSITORY_TEMPLATE_IN_USE');
    }

    await transaction.execute(
      'DELETE FROM weacon_requirement_templates WHERE id = ? AND team_id = ?',
      [templateId, teamId],
    );
  }, { isolationLevel: 'READ COMMITTED' });
}

export async function updateRepositoryTemplateRepos(
  teamId: number,
  templateId: number,
  actor: TeamActorId,
  input: RepositoryTemplateRepoInput,
) {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const repos = normalizeRepos(input);
  await executeWeacon(
    'UPDATE weacon_requirement_templates SET repo_config = ? WHERE id = ? AND team_id = ?',
    [JSON.stringify(repos), templateId, teamId],
  );
  const row = await queryOneWeaconRow<RepositoryTemplate>(
    'SELECT * FROM weacon_requirement_templates WHERE id = ? AND team_id = ?',
    [templateId, teamId],
  );
  if (!row) throw new TeamError('仓库模板不存在', 404, 'REPOSITORY_TEMPLATE_NOT_FOUND');
  return normalizeTemplate(row);
}

function repositoryName(gitUrl: string): string {
  return gitUrl.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') || '';
}

export async function resolveRepositoryTemplateRepos(
  teamId: number,
  templateId: number,
  actor: TeamActorId,
): Promise<{ templateName: string; repos: ResolvedRepositoryTemplateRepo[] }> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  const template = await queryOneWeaconRow<{
    name: string;
    repo_config: RepositoryTemplateRepo[] | string;
  }>(
    'SELECT name, repo_config FROM weacon_requirement_templates WHERE id = ? AND team_id = ?',
    [templateId, teamId],
  );
  if (!template) throw new TeamError('仓库模板不存在', 404, 'REPOSITORY_TEMPLATE_NOT_FOUND');
  const repos = parseRepoConfig(template.repo_config);
  return {
    templateName: template.name,
    repos: repos.map((repo) => ({ ...repo, name: repositoryName(repo.gitUrl) })),
  };
}

/**
 * Resolve a repository template that was already persisted as part of a trusted
 * server-side binding (for example, a user Bot's worktree configuration).
 *
 * Unlike the interactive team APIs, background provisioning must not depend on
 * whichever team the owner currently has selected in the Platform UI. The
 * template's own team remains the data-ownership source for the requirement and
 * task records created from it.
 */
export async function resolveBoundRepositoryTemplateRepos(
  templateId: number,
): Promise<{ teamId: number; templateName: string; repos: ResolvedRepositoryTemplateRepo[] }> {
  await ensureWeaconSchema();
  const template = await queryOneWeaconRow<{
    team_id: number;
    name: string;
    repo_config: RepositoryTemplateRepo[] | string;
  }>(
    'SELECT team_id, name, repo_config FROM weacon_requirement_templates WHERE id = ?',
    [templateId],
  );
  if (!template) throw new TeamError('Bot 绑定的仓库模板不存在或已被删除', 404, 'REPOSITORY_TEMPLATE_NOT_FOUND');
  const repos = parseRepoConfig(template.repo_config);
  return {
    teamId: template.team_id,
    templateName: template.name,
    repos: repos.map((repo) => ({ ...repo, name: repositoryName(repo.gitUrl) })),
  };
}
