import 'server-only';

import { executeWeacon, queryWeaconRows, queryOneWeaconRow } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams';
import type { TeamActorId } from '../teams/service';
import type {
  RepositoryAutomationConfig,
  RepositoryScriptConfig,
  TeamRepository,
  TeamRepositoryConfigInput,
  TeamRepositoryInput,
} from './types';

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_SCRIPT_CONFIG: RepositoryScriptConfig = { version: 1, scripts: [] };
const DEFAULT_AUTOMATION_CONFIG: RepositoryAutomationConfig = { version: 1, automations: [] };

interface RepositoryAccess {
  archived_at: string | null;
  role: 'admin' | 'member' | 'observer' | null;
}

function actorIds(actor: TeamActorId): string[] {
  const values = typeof actor === 'string' ? [actor] : actor;
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function requireAccess(teamId: number, actor: TeamActorId, write = false): Promise<void> {
  const ids = actorIds(actor);
  if (!ids.length) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  const placeholders = ids.map(() => '?').join(',');
  const access = await queryOneWeaconRow<RepositoryAccess>(
    `SELECT t.archived_at,
            (SELECT tm.role FROM weacon_team_members tm
              WHERE tm.team_id = t.id AND tm.user_id IN (${placeholders})
              ORDER BY FIELD(tm.user_id, ${placeholders}) LIMIT 1) AS role
       FROM weacon_teams t
      WHERE t.id = ?`,
    [...ids, ...ids, teamId],
  );
  if (!access) throw new TeamError('团队不存在', 404, 'TEAM_NOT_FOUND');
  if (!access.role) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
  if (access.archived_at) throw new TeamError('团队已归档', 409, 'TEAM_ARCHIVED');
  if (write && access.role === 'observer') {
    throw new TeamError('团队观察者只能查看仓库配置', 403, 'TEAM_REPOSITORY_READ_ONLY');
  }
}

function normalizeGitPath(input: TeamRepositoryInput): string {
  const gitPath = input.gitPath.trim();
  if (!gitPath || [...gitPath].length > 1024) {
    throw new TeamError('Git 路径需为 1-1024 字符', 400, 'INVALID_REPOSITORY_GIT_PATH');
  }
  return gitPath;
}

function safeRelative(value: unknown, field: string, fallback?: string): string {
  const raw = String(value ?? fallback ?? '').trim().replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.includes('\0')) {
    throw new TeamError(`${field} 必须是相对路径`, 400, 'INVALID_REPOSITORY_CONFIG');
  }
  const parts = raw.replace(/^\.\//, '').split('/');
  if (parts.includes('..')) {
    throw new TeamError(`${field} 不能越过仓库目录`, 400, 'INVALID_REPOSITORY_CONFIG');
  }
  return parts.filter((part) => part && part !== '.').join('/') || '.';
}

function parseConfig<T>(value: T | string): T {
  return typeof value === 'string' ? JSON.parse(value) as T : value;
}

function normalizeRow(row: TeamRepository): TeamRepository {
  return {
    ...row,
    script_config: parseConfig(row.script_config),
    automation_config: parseConfig(row.automation_config),
  };
}

function normalizeConfig(input: TeamRepositoryConfigInput): TeamRepositoryConfigInput {
  if (input.scriptConfig?.version !== 1 || !Array.isArray(input.scriptConfig.scripts)) {
    throw new TeamError('Script 配置版本必须为 1', 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
  }
  if (input.scriptConfig.scripts.length > 30) {
    throw new TeamError('单个仓库最多关联 30 个 Script', 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
  }
  const scriptIds = new Set<string>();
  const scripts = input.scriptConfig.scripts.map((script, index) => {
    const id = script.id.trim();
    const name = script.name.trim();
    if (!ID_PATTERN.test(id) || scriptIds.has(id)) {
      throw new TeamError(`Script ${index + 1} 的 ID 无效或重复`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
    }
    scriptIds.add(id);
    if (!Number.isSafeInteger(script.scriptId) || script.scriptId <= 0) {
      throw new TeamError(`Script ${id} 未关联有效脚本`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
    }
    if (!name || [...name].length > 128) {
      throw new TeamError(`Script ${id} 的名称需为 1-128 字符`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
    }
    if (script.args.length > 50 || script.args.some((arg) => typeof arg !== 'string' || arg.length > 4096)) {
      throw new TeamError(`Script ${id} 的参数无效`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(script.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 16_384) {
        throw new TeamError(`Script ${id} 的环境变量 ${key} 无效`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
      }
      env[key] = value;
    }
    if (!Number.isInteger(script.stopTimeoutSeconds)
      || script.stopTimeoutSeconds < 1
      || script.stopTimeoutSeconds > 60) {
      throw new TeamError(`Script ${id} 的停止超时需为 1-60 秒`, 400, 'INVALID_REPOSITORY_SCRIPT_CONFIG');
    }
    return {
      scriptId: script.scriptId,
      id,
      name,
      ...(script.description?.trim() ? { description: script.description.trim().slice(0, 512) } : {}),
      entry: `team-script-${script.scriptId}.sh`,
      cwd: safeRelative(script.cwd, `Script ${id} cwd`, '.'),
      args: script.args,
      env,
      restart: 'never' as const,
      stopTimeoutSeconds: script.stopTimeoutSeconds,
    };
  });

  if (input.automationConfig?.version !== 1 || !Array.isArray(input.automationConfig.automations)) {
    throw new TeamError('Automation 配置版本必须为 1', 400, 'INVALID_REPOSITORY_AUTOMATION_CONFIG');
  }
  const automationIds = new Set<string>();
  let stepCount = 0;
  const automations = input.automationConfig.automations.map((automation, automationIndex) => {
    const id = automation.id.trim();
    if (!ID_PATTERN.test(id) || automationIds.has(id)) {
      throw new TeamError(
        `Automation ${automationIndex + 1} 的 ID 无效或重复`,
        400,
        'INVALID_REPOSITORY_AUTOMATION_CONFIG',
      );
    }
    automationIds.add(id);
    const stepIds = new Set<string>();
    const steps = automation.steps.map((step, stepIndex) => {
      stepCount += 1;
      const stepId = step.id.trim();
      const name = step.name.trim();
      if (!ID_PATTERN.test(stepId) || stepIds.has(stepId)) {
        throw new TeamError(
          `Automation ${id} 的步骤 ${stepIndex + 1} ID 无效或重复`,
          400,
          'INVALID_REPOSITORY_AUTOMATION_CONFIG',
        );
      }
      stepIds.add(stepId);
      if (!name || [...name].length > 128) {
        throw new TeamError(`Automation ${id} 的步骤名称无效`, 400, 'INVALID_REPOSITORY_AUTOMATION_CONFIG');
      }
      if (!Number.isSafeInteger(step.scriptId) || step.scriptId <= 0) {
        throw new TeamError(`Automation ${id} 的步骤未关联有效脚本`, 400, 'INVALID_REPOSITORY_AUTOMATION_CONFIG');
      }
      if (!Number.isInteger(step.timeoutSeconds) || step.timeoutSeconds < 1 || step.timeoutSeconds > 7200) {
        throw new TeamError(`Automation ${id} 的步骤超时需为 1-7200 秒`, 400, 'INVALID_REPOSITORY_AUTOMATION_CONFIG');
      }
      return {
        id: stepId,
        name,
        scriptId: step.scriptId,
        cwd: safeRelative(step.cwd, `Automation ${id} cwd`, '.'),
        blocking: step.blocking !== false,
        timeoutSeconds: step.timeoutSeconds,
      };
    });
    return { id, trigger: 'task.after_worktree_created' as const, steps };
  });
  if (stepCount > 20) {
    throw new TeamError('单个仓库最多配置 20 个 Automation 步骤', 400, 'INVALID_REPOSITORY_AUTOMATION_CONFIG');
  }
  return {
    scriptConfig: { version: 1, scripts },
    automationConfig: { version: 1, automations },
  };
}

function mapWriteError(error: unknown): never {
  if (error instanceof Error) {
    const databaseError = error as Error & { code?: string; original?: { code?: string } };
    if (databaseError.code === 'ER_DUP_ENTRY' || databaseError.original?.code === 'ER_DUP_ENTRY') {
      throw new TeamError('当前团队已配置该仓库', 409, 'TEAM_REPOSITORY_PATH_CONFLICT');
    }
  }
  throw error;
}

export async function listTeamRepositories(teamId: number, actor: TeamActorId): Promise<TeamRepository[]> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  const rows = await queryWeaconRows<TeamRepository>(
    'SELECT * FROM weacon_team_repositories WHERE team_id = ? ORDER BY updated_at DESC, id DESC',
    [teamId],
  );
  return rows.map(normalizeRow);
}

export async function createTeamRepository(
  teamId: number,
  actor: TeamActorId,
  input: TeamRepositoryInput,
): Promise<TeamRepository> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const gitPath = normalizeGitPath(input);
  try {
    const result = await executeWeacon(
      `INSERT INTO weacon_team_repositories
         (team_id, git_path, script_config, automation_config, created_by)
       VALUES (?, ?, ?, ?, ?)`,
      [
        teamId,
        gitPath,
        JSON.stringify(DEFAULT_SCRIPT_CONFIG),
        JSON.stringify(DEFAULT_AUTOMATION_CONFIG),
        actorIds(actor)[0],
      ],
    );
    const repository = await queryOneWeaconRow<TeamRepository>(
      'SELECT * FROM weacon_team_repositories WHERE id = ? AND team_id = ?',
      [result.insertId, teamId],
    );
    if (!repository) throw new Error('仓库配置创建后读取失败');
    return normalizeRow(repository);
  } catch (error) {
    mapWriteError(error);
  }
}

export async function updateTeamRepositoryConfig(
  teamId: number,
  repositoryId: number,
  actor: TeamActorId,
  input: TeamRepositoryConfigInput,
): Promise<TeamRepository> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const value = normalizeConfig(input);
  const referencedIds = new Set<number>();
  for (const script of value.scriptConfig.scripts) referencedIds.add(script.scriptId);
  for (const automation of value.automationConfig.automations) {
    for (const step of automation.steps) referencedIds.add(step.scriptId);
  }
  if (referencedIds.size) {
    const ids = [...referencedIds];
    const rows = await queryWeaconRows<{ id: number }>(
      `SELECT id FROM weacon_team_scripts
        WHERE team_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
      [teamId, ...ids],
    );
    if (rows.length !== ids.length) {
      throw new TeamError('只能关联当前团队中存在的脚本', 400, 'INVALID_REPOSITORY_SCRIPT_REFERENCE');
    }
  }
  const result = await executeWeacon(
    `UPDATE weacon_team_repositories
        SET script_config = ?, automation_config = ?
      WHERE id = ? AND team_id = ?`,
    [JSON.stringify(value.scriptConfig), JSON.stringify(value.automationConfig), repositoryId, teamId],
  );
  if (!result.affectedRows) throw new TeamError('仓库配置不存在', 404, 'TEAM_REPOSITORY_NOT_FOUND');
  const repository = await queryOneWeaconRow<TeamRepository>(
    'SELECT * FROM weacon_team_repositories WHERE id = ? AND team_id = ?',
    [repositoryId, teamId],
  );
  if (!repository) throw new TeamError('仓库配置不存在', 404, 'TEAM_REPOSITORY_NOT_FOUND');
  return normalizeRow(repository);
}

interface RepositoryConfigTarget {
  name: string;
  gitPath: string;
}

interface MaterializedRepositoryConfig {
  repoName: string;
  scriptConfig: {
    version: 1;
    scripts: Array<Omit<RepositoryScriptConfig['scripts'][number], 'scriptId'>>;
  };
  automationConfig: {
    version: 1;
    automations: Array<{
      id: string;
      trigger: 'task.after_worktree_created';
      steps: Array<{
        id: string;
        name: string;
        run: string;
        cwd: string;
        blocking: boolean;
        timeoutSeconds: number;
      }>;
    }>;
  };
  files: Array<{ relativePath: string; content: string; executable: boolean }>;
}

interface ScriptContentRow {
  id: number;
  content: string;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function materializeTeamRepositoryConfigs(
  teamId: number,
  actor: TeamActorId,
  targets: RepositoryConfigTarget[],
): Promise<MaterializedRepositoryConfig[]> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor);
  const usableTargets = targets.filter((target) => target.name && target.gitPath);
  if (!usableTargets.length) return [];
  const paths = [...new Set(usableTargets.map((target) => target.gitPath))];
  const repositories = (
    await queryWeaconRows<TeamRepository>(
      `SELECT * FROM weacon_team_repositories
        WHERE team_id = ? AND git_path IN (${paths.map(() => '?').join(',')})`,
      [teamId, ...paths],
    )
  ).map(normalizeRow);
  const byPath = new Map(repositories.map((repository) => [repository.git_path, repository]));
  const referencedScriptIds = new Set<number>();
  for (const repository of repositories) {
    for (const script of repository.script_config.scripts) referencedScriptIds.add(script.scriptId);
    for (const automation of repository.automation_config.automations) {
      for (const step of automation.steps) referencedScriptIds.add(step.scriptId);
    }
  }
  const scriptIds = [...referencedScriptIds];
  const scriptRows = scriptIds.length
    ? await queryWeaconRows<ScriptContentRow>(
        `SELECT id, content FROM weacon_team_scripts
          WHERE team_id = ? AND id IN (${scriptIds.map(() => '?').join(',')})`,
        [teamId, ...scriptIds],
      )
    : [];
  const contentById = new Map(scriptRows.map((script) => [script.id, script.content]));
  if (contentById.size !== referencedScriptIds.size) {
    throw new TeamError('仓库配置关联了已删除的团队脚本，请先修复关联配置', 409, 'STALE_REPOSITORY_SCRIPT');
  }

  return usableTargets.flatMap((target): MaterializedRepositoryConfig[] => {
    const repository = byPath.get(target.gitPath);
    if (!repository) return [];
    const files = new Map<string, { relativePath: string; content: string; executable: boolean }>();
    const scripts = repository.script_config.scripts.map(({ scriptId, ...script }) => {
      const entry = `team-script-${scriptId}.sh`;
      files.set(`.weacon/scripts/${entry}`, {
        relativePath: `.weacon/scripts/${entry}`,
        content: contentById.get(scriptId) ?? '',
        executable: true,
      });
      return { ...script, entry };
    });
    const automations = repository.automation_config.automations.map((automation) => ({
      id: automation.id,
      trigger: automation.trigger,
      steps: automation.steps.map(({ scriptId, ...step }) => {
        const relativePath = `.weacon/hooks/platform-${automation.id}-${step.id}.sh`;
        files.set(relativePath, {
          relativePath,
          content: contentById.get(scriptId) ?? '',
          executable: true,
        });
        return {
          ...step,
          run: `bash "$WEACON_TASK_SCRIPTS_ROOT"/${shellSingleQuote(target.name)}/${shellSingleQuote(relativePath)}`,
        };
      }),
    }));
    return [{
      repoName: target.name,
      scriptConfig: { version: 1, scripts },
      automationConfig: { version: 1, automations },
      files: [...files.values()],
    }];
  });
}

export async function deleteTeamRepository(
  teamId: number,
  repositoryId: number,
  actor: TeamActorId,
): Promise<void> {
  await ensureWeaconSchema();
  await requireAccess(teamId, actor, true);
  const result = await executeWeacon(
    'DELETE FROM weacon_team_repositories WHERE id = ? AND team_id = ?',
    [repositoryId, teamId],
  );
  if (!result.affectedRows) throw new TeamError('仓库配置不存在', 404, 'TEAM_REPOSITORY_NOT_FOUND');
}
