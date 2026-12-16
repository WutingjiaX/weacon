import { taskAgentSkillRoot } from '../actions/task-agent-runtime.js';
import path from 'node:path';
import { resolveSkillOrigin } from '../actions/skill-origin.js';
import { configuredModels, globalDshHome, dshEnvironment, readDshConfig, DSH_RESOURCE_LIMITS } from './config.js';
import { queryDsh } from './runtime.js';
import { record, type DshLaunch, type Row } from './types.js';

export function dshSkillDirs(taskId: string): string[] {
  return [taskAgentSkillRoot(taskId), path.join(globalDshHome(), 'skills')];
}
export function readOnlyLaunch(operation: DshLaunch['operation'], cwd: string, home: string, sessionId = ''): DshLaunch {
  return { operation, cwd, home, sessionId, resume: false, patch: '', provider: '', model: '', permission: 'workspace-write', plan: false, content: [] };
}
export async function dshOptions(taskId: string, cwd: string, rows: Row[] = readDshConfig()) {
  const response = await queryDsh({ ...readOnlyLaunch('options', cwd, globalDshHome()), skillDirs: dshSkillDirs(taskId) }, dshEnvironment(rows));
  let models = configuredModels(rows);
  if (!rows.some((row) => row.id === 'llm-deepseek' && Array.isArray(record(row.config).models))) {
    models = [...models, ...configuredModels([{ id: 'llm-deepseek', config: { models: response.models } }])];
  }
  const skills = (Array.isArray(response.skills) ? response.skills : []).map(record).filter((skill) => record(skill.invocation).userInvocable !== false).map((skill) => ({
    name: String(skill.name), label: String(skill.name), description: String(skill.description ?? ''),
    origin: resolveSkillOrigin({ cwd, providerHome: globalDshHome(), scope: String(skill.source ?? '').startsWith('project') ? 'project' : 'user', file: skill.path }),
  }));
  return { models, skills, commands: [{ name: 'compact' }, { name: 'stop' }, { name: 'plan' }],
    resourceKinds: models.some((model) => model.input.includes('image')) ? ['image'] : [], resourceLimits: DSH_RESOURCE_LIMITS,
    defaultModel: models[0]?.id, currentModel: models[0]?.id,
 };
}
