import 'server-only';
import { parseModules, signConfigShare, verifyConfigShare } from './share';
import { TEAM_CONFIG_MODULES, type TeamConfigImportOptions } from './types';

import { type WeaconTransaction, withWeaconTransaction } from '../rds';
import { ensureWeaconSchema } from '../rds/schema';
import { TeamError } from '../teams';
import type { TeamActorId } from '../teams/service';
import type { RepositoryAutomationConfig, RepositoryScriptConfig } from '../team-repositories';
import type { TeamConfigImportConflict, TeamConfigImportPreview, TeamConfigImportResult } from './types';

interface TeamAccessRow {
	id: number;
	name: string;
	archived_at: string | null;
	role: 'admin' | 'member' | 'observer' | null;
}

interface ScriptRow {
	id: number;
	name: string;
	description: string | null;
	content: string;
}

interface RepositoryRow {
	git_path: string;
	script_config: RepositoryScriptConfig | string;
	automation_config: RepositoryAutomationConfig | string;
}

interface TemplateRow {
	name: string;
	description: string | null;
	repo_config: unknown[] | string;
}

function actorIds(actor: TeamActorId): string[] {
	const values = typeof actor === 'string' ? [actor] : actor;
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function requireAccess(
	transaction: WeaconTransaction,
	teamId: number,
	actor: TeamActorId,
	write: boolean,
): Promise<TeamAccessRow> {
	const ids = actorIds(actor);
	if (!ids.length) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
	const placeholders = ids.map(() => '?').join(',');
	const team = await transaction.queryOne<TeamAccessRow>(
		`SELECT t.id, t.name, t.archived_at,
		        (SELECT tm.role FROM weacon_team_members tm
		          WHERE tm.team_id = t.id AND tm.user_id IN (${placeholders})
		          ORDER BY FIELD(tm.user_id, ${placeholders}) LIMIT 1) AS role
		   FROM weacon_teams t
		  WHERE t.id = ?
		  FOR UPDATE`,
		[...ids, ...ids, teamId],
	);
	if (!team) throw new TeamError('团队不存在', 404, 'TEAM_NOT_FOUND');
	if (!team.role) throw new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER');
	if (team.archived_at) throw new TeamError('团队已归档', 409, 'TEAM_ARCHIVED');
	if (write && team.role === 'observer') {
		throw new TeamError('团队观察者不能导入或导出团队配置', 403, 'TEAM_CONFIG_IMPORT_READ_ONLY');
	}
	return team;
}

async function readSourceRows(transaction: WeaconTransaction, sourceTeamId: number) {
	const scripts = await transaction.query<ScriptRow>(
		'SELECT id, name, description, content FROM weacon_team_scripts WHERE team_id = ? ORDER BY id',
		[sourceTeamId],
	);
	const repositories = await transaction.query<RepositoryRow>(
		`SELECT git_path, script_config, automation_config
		   FROM weacon_team_repositories WHERE team_id = ? ORDER BY id`,
		[sourceTeamId],
	);
	const templates = await transaction.query<TemplateRow>(
		`SELECT name, description, repo_config
		   FROM weacon_requirement_templates WHERE team_id = ? ORDER BY id`,
		[sourceTeamId],
	);
	return { scripts, repositories, templates };
}

async function findConflicts(
	transaction: WeaconTransaction,
	sourceTeamId: number,
	targetTeamId: number,
): Promise<TeamConfigImportConflict[]> {
	const scripts = await transaction.query<{ name: string }>(
		`SELECT DISTINCT source.name
		   FROM weacon_team_scripts source
		   JOIN weacon_team_scripts target ON target.team_id = ? AND target.name = source.name
		  WHERE source.team_id = ? ORDER BY source.name`,
		[targetTeamId, sourceTeamId],
	);
	const repositories = await transaction.query<{ git_path: string }>(
		`SELECT DISTINCT source.git_path
		   FROM weacon_team_repositories source
		   JOIN weacon_team_repositories target ON target.team_id = ? AND target.git_path = source.git_path
		  WHERE source.team_id = ? ORDER BY source.git_path`,
		[targetTeamId, sourceTeamId],
	);
	const templates = await transaction.query<{ name: string }>(
		`SELECT DISTINCT source.name
		   FROM weacon_requirement_templates source
		   JOIN weacon_requirement_templates target ON target.team_id = ? AND target.name = source.name
		  WHERE source.team_id = ? ORDER BY source.name`,
		[targetTeamId, sourceTeamId],
	);
	return [
		...scripts.map(({ name }) => ({ module: 'scripts' as const, key: name, reason: '当前团队存在同名脚本' })),
		...repositories.map(({ git_path }) => ({
			module: 'repositories' as const,
			key: git_path,
			reason: '当前团队已配置该仓库',
		})),
		...templates.map(({ name }) => ({
			module: 'repositoryTemplates' as const,
			key: name,
			reason: '当前团队存在同名仓库模板',
		})),
	];
}

function parseJson<T>(value: T | string, label: string): T {
	try {
		return typeof value === 'string' ? JSON.parse(value) as T : value;
	} catch {
		throw new TeamError(`来源团队的${label}格式异常`, 409, 'INVALID_SOURCE_TEAM_CONFIG');
	}
}

function remapRepositoryConfig(
	repository: RepositoryRow,
	scriptIdMap: Map<number, number>,
): { scriptConfig: RepositoryScriptConfig; automationConfig: RepositoryAutomationConfig } {
	const scriptConfig = parseJson(repository.script_config, `仓库 ${repository.git_path} Script 配置`);
	const automationConfig = parseJson(repository.automation_config, `仓库 ${repository.git_path} Automation 配置`);
	if (scriptConfig.version !== 1 || !Array.isArray(scriptConfig.scripts)
		|| automationConfig.version !== 1 || !Array.isArray(automationConfig.automations)) {
		throw new TeamError(`来源团队的仓库 ${repository.git_path} 配置格式异常`, 409, 'INVALID_SOURCE_TEAM_CONFIG');
	}
	const remapId = (sourceId: number): number => {
		const targetId = scriptIdMap.get(sourceId);
		if (!targetId) {
			throw new TeamError(
				`来源团队的仓库 ${repository.git_path} 引用了不存在的脚本`,
				409,
				'STALE_SOURCE_TEAM_SCRIPT',
			);
		}
		return targetId;
	};
	return {
		scriptConfig: {
			...scriptConfig,
			scripts: scriptConfig.scripts.map((script) => {
				const scriptId = remapId(script.scriptId);
				return { ...script, scriptId, entry: `team-script-${scriptId}.sh` };
			}),
		},
		automationConfig: {
			...automationConfig,
			automations: automationConfig.automations.map((automation) => ({
				...automation,
				steps: automation.steps.map((step) => ({ ...step, scriptId: remapId(step.scriptId) })),
			})),
		},
	};
}

async function validateRequest(
	transaction: WeaconTransaction,
	targetTeamId: number,
	sourceTeamId: number,
	actor: TeamActorId,
	options: TeamConfigImportOptions,
) {
	const share = options.shareToken ? await verifyConfigShare(options.shareToken) : undefined;
	const modules = parseModules(options.modules ?? share?.modules ?? TEAM_CONFIG_MODULES);
	if (share && (share.sourceTeam.id !== sourceTeamId || modules.some((item) => !share.modules.includes(item)))) {
		throw new TeamError("不能增加分享链接未授权的配置类别", 403, "CONFIG_SHARE_SCOPE");
	}
	if (sourceTeamId === targetTeamId) {
		throw new TeamError('不能从当前团队导入配置', 400, 'SAME_TEAM_CONFIG_IMPORT');
	}
	// Always lock both team rows in ID order so inverse imports cannot deadlock.
	const access = new Map<number, TeamAccessRow>();
	for (const teamId of [sourceTeamId, targetTeamId].sort((left, right) => left - right)) {
		access.set(teamId, await requireAccess(transaction, teamId, teamId === sourceTeamId && share ? share.actor : actor, teamId === targetTeamId || Boolean(share)));
	}
	const targetTeam = access.get(targetTeamId);
	const sourceTeam = access.get(sourceTeamId);
	if (!targetTeam || !sourceTeam) throw new Error('团队访问校验结果缺失');
	return { sourceTeam, targetTeam, modules };
}

export async function previewTeamConfigImport(
	targetTeamId: number,
	sourceTeamId: number,
	actor: TeamActorId,
	options: TeamConfigImportOptions = {},
): Promise<TeamConfigImportPreview> {
	await ensureWeaconSchema();
	return withWeaconTransaction(async (transaction) => {
		const { sourceTeam, modules } = await validateRequest(transaction, targetTeamId, sourceTeamId, actor, options);
		const { rows, conflicts } = await prepareImport(transaction, sourceTeamId, targetTeamId, modules);
		return {
			sourceTeam: { id: sourceTeam.id, name: sourceTeam.name },
			scripts: rows.scripts.length,
			repositories: rows.repositories.length,
			repositoryTemplates: rows.templates.length,
			conflicts,
		};
	});
}

export async function importTeamConfig(
	targetTeamId: number,
	sourceTeamId: number,
	actor: TeamActorId,
	options: TeamConfigImportOptions = {},
): Promise<TeamConfigImportResult> {
	await ensureWeaconSchema();
	return withWeaconTransaction(async (transaction) => {
		const { modules } = await validateRequest(transaction, targetTeamId, sourceTeamId, actor, options);
		const { rows, conflicts, scriptIdMap } = await prepareImport(transaction, sourceTeamId, targetTeamId, modules);
		if (conflicts.length) {
			throw new TeamError(
				`存在 ${conflicts.length} 项配置冲突，请处理后重试`,
				409,
				'TEAM_CONFIG_IMPORT_CONFLICT',
			);
		}
		const createdBy = actorIds(actor)[0];
		try {
			for (const script of rows.scripts) {
				const result = await transaction.execute(
					`INSERT INTO weacon_team_scripts
					   (team_id, name, description, content, created_by) VALUES (?, ?, ?, ?, ?)`,
					[targetTeamId, script.name, script.description, script.content, createdBy],
				);
				scriptIdMap.set(script.id, result.insertId);
			}
			for (const repository of rows.repositories) {
				const config = remapRepositoryConfig(repository, scriptIdMap);
				await transaction.execute(
					`INSERT INTO weacon_team_repositories
					   (team_id, git_path, script_config, automation_config, created_by)
					 VALUES (?, ?, ?, ?, ?)`,
					[
						targetTeamId,
						repository.git_path,
						JSON.stringify(config.scriptConfig),
						JSON.stringify(config.automationConfig),
						createdBy,
					],
				);
			}
			for (const template of rows.templates) {
				const repoConfig = parseJson(template.repo_config, `仓库模板 ${template.name}`);
				if (!Array.isArray(repoConfig)) {
					throw new TeamError(
						`来源团队的仓库模板 ${template.name} 格式异常`,
						409,
						'INVALID_SOURCE_TEAM_CONFIG',
					);
				}
				await transaction.execute(
					`INSERT INTO weacon_requirement_templates
					   (team_id, created_by, name, description, repo_config) VALUES (?, ?, ?, ?, ?)`,
					[
						targetTeamId,
						createdBy,
						template.name,
						template.description,
						JSON.stringify(repoConfig),
					],
				);
			}
		} catch (error) {
			const databaseError = error as Error & { code?: string; original?: { code?: string } };
			if (databaseError.code === 'ER_DUP_ENTRY' || databaseError.original?.code === 'ER_DUP_ENTRY') {
				throw new TeamError('导入期间目标团队配置发生冲突，请重新预览后重试', 409, 'TEAM_CONFIG_IMPORT_CONFLICT');
			}
			throw error;
		}
		return {
			scripts: rows.scripts.length,
			repositories: rows.repositories.length,
			repositoryTemplates: rows.templates.length,
		};
	});
}

async function prepareImport(transaction: WeaconTransaction, sourceTeamId: number, targetTeamId: number, modules: import('./types').TeamConfigImportModule[]) {
	const source = await readSourceRows(transaction, sourceTeamId);
	const rows = {
		scripts: modules.includes('scripts') ? source.scripts : [],
		repositories: modules.includes('repositories') ? source.repositories : [],
		templates: modules.includes('repositoryTemplates') ? source.templates : [],
	};
	const conflicts = (await findConflicts(transaction, sourceTeamId, targetTeamId)).filter((item) => modules.includes(item.module));
	const scriptIdMap = new Map<number, number>();
	if (rows.repositories.length) {
		const targetScripts = modules.includes('scripts') ? [] : await transaction.query<ScriptRow>(
			'SELECT id, name, description, content FROM weacon_team_scripts WHERE team_id = ? ORDER BY id', [targetTeamId]);
		for (const script of source.scripts) {
			const target = targetScripts.find((item) => item.name === script.name && item.content === script.content);
			if (modules.includes('scripts') || target) scriptIdMap.set(script.id, target?.id ?? script.id);
		}
		for (const repository of rows.repositories) {
			try { remapRepositoryConfig(repository, scriptIdMap); }
			catch (error) {
				conflicts.push({
					module: 'repositories', key: repository.git_path,
					reason: error instanceof TeamError && error.code === 'STALE_SOURCE_TEAM_SCRIPT'
						? '缺少依赖脚本：请同时导入脚本管理，或先在目标团队创建名称和内容一致的脚本' : (error as Error).message
				});
			}
		}
	}
	return { rows, conflicts, scriptIdMap };
}

export async function exportTeamConfig(sourceTeamId: number, actor: TeamActorId, selected: unknown) {
	const modules = parseModules(selected);
	await ensureWeaconSchema();
	return withWeaconTransaction(async (transaction) => {
		const team = await requireAccess(transaction, sourceTeamId, actor, true);
		const share = { sourceTeam: { id: team.id, name: team.name }, modules };
		return { ...share, token: await signConfigShare(share, actorIds(actor)) };
	});
}

export async function resolveTeamConfigShare(token: string) {
	const share = await verifyConfigShare(token);
	await ensureWeaconSchema();
	return withWeaconTransaction(async (transaction) => {
		const team = await requireAccess(transaction, share.sourceTeam.id, share.actor, true);
		return { sourceTeam: { id: team.id, name: team.name }, modules: share.modules };
	});
}
