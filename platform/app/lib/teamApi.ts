import type { OrcaConnector, OrcaRegistration } from '@/module/orca/types';
import type { TeamConfigImportOptions, TeamConfigImportModule, TeamConfigShare } from '@/module/team-config-import/types';
import type { RequirementSummary, RequirementTaskSummary, RequirementViewTask, TeamDetail, TeamRole, TeamSummary, TeamUserOption } from '@/module/teams/types';
import type { TeamScript, TeamScriptInput } from '@/module/team-scripts';
import type {
  TeamRepository,
  TeamRepositoryConfigInput,
  TeamRepositoryInput,
} from '@/module/team-repositories';
import type {
  RepositoryTemplate,
  RepositoryTemplateInput,
  RepositoryTemplateRepoInput,
} from '@/module/repository-templates';
import type { RequirementAssociationField, TeamCollaborationConfig } from '@/module/team-collaboration-config';
import type { TeamConfigImportPreview, TeamConfigImportResult } from '@/module/team-config-import';
import type {
  DigitalEmployeeAgentShares, DispatchAccess, OrchestratorConfig, OrchestratorInput, SharedDevbox, TaskOption, TeamDigitalEmployeeConfig,
} from '@/module/team-digital-employees/types';
import { withBase } from './basePath';

interface ApiEnvelope {
  ok: boolean;
  error?: string;
}

async function api<T extends ApiEnvelope>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(withBase(path), {
    ...init,
    cache: 'no-store',
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  const body = (await response.json()) as T;
  if (!response.ok || !body.ok) throw new Error(body.error || `请求失败（${response.status}）`);
  return body;
}

export const teamApi = {
  listOrcaConnectors: async (teamId: number, signal: AbortSignal) =>
    (await api<ApiEnvelope & { connectors: OrcaConnector[] }>(
      `/api/teams/${teamId}/orca-connectors`, { signal },
    )).connectors,
  issueOrcaRegistration: async (teamId: number) =>
    (await api<ApiEnvelope & { registration: OrcaRegistration }>(
      `/api/teams/${teamId}/orca-connectors`, { method: 'POST' },
    )).registration,
  removeOrcaConnector: (teamId: number, id: string) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/orca-connectors?${new URLSearchParams({ id })}`, { method: 'DELETE' }),
  getDigitalEmployeeConfig: async (teamId: number, signal?: AbortSignal) =>
    (await api<ApiEnvelope & { config: TeamDigitalEmployeeConfig }>(
      `/api/teams/${teamId}/digital-employees`, { signal },
    )).config,
  setDigitalEmployeeAgentShare: async (teamId: number, agentConfigId: number, enabled: boolean) =>
    (await api<ApiEnvelope & { agentShares: DigitalEmployeeAgentShares }>(
      `/api/teams/${teamId}/digital-employees${enabled ? '' : `?${new URLSearchParams({ agentConfigId: String(agentConfigId) })}`}`,
      enabled ? { method: 'POST', body: JSON.stringify({ agentConfigId }) } : { method: 'DELETE' },
    )).agentShares,
  listOrchestratorTasks: async (teamId: number, devboxId: string, signal?: AbortSignal) =>
    (await api<ApiEnvelope & { tasks: TaskOption[] }>(
      `/api/teams/${teamId}/digital-employees?${new URLSearchParams({ devboxId })}`, { signal },
    )).tasks,
  saveOrchestrator: async (teamId: number, input: OrchestratorInput) =>
    (await api<ApiEnvelope & { orchestrator: OrchestratorConfig }>(
      `/api/teams/${teamId}/digital-employees`, { method: 'PUT', body: JSON.stringify(input) },
    )).orchestrator,
  removeOrchestrator: (teamId: number) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/digital-employees`, {
      method: 'PATCH', body: JSON.stringify({ operation: 'remove' }),
    }),
  launchOrchestrator: (teamId: number, requestId: string) =>
    api<ApiEnvelope & { taskId: string; chatId: string }>(`/api/teams/${teamId}/digital-employees`, {
      method: 'PATCH', body: JSON.stringify({ operation: 'launch', requestId }),
    }),
  addDigitalEmployeeDevbox: async (teamId: number, devboxId: string) =>
    (await api<ApiEnvelope & { sharedDevboxes: SharedDevbox[] }>(
      `/api/teams/${teamId}/digital-employees`, { method: 'POST', body: JSON.stringify({ devboxId }) },
    )).sharedDevboxes,
  removeDigitalEmployeeDevbox: async (teamId: number, devboxId: string) =>
    (await api<ApiEnvelope & { sharedDevboxes: SharedDevbox[] }>(
      `/api/teams/${teamId}/digital-employees?${new URLSearchParams({ devboxId })}`, { method: 'DELETE' },
    )).sharedDevboxes,
  getOrchestratorDispatchAccess: async (teamId: number, devboxId: string, signal?: AbortSignal) =>
    (await api<ApiEnvelope & { access: DispatchAccess }>(
      `/api/teams/${teamId}/digital-employees/dispatch-access?${new URLSearchParams({ devboxId })}`, { signal },
    )).access,
  setOrchestratorDispatchTasks: async (teamId: number, devboxId: string, taskIds: string[]) =>
    (await api<ApiEnvelope & { access: DispatchAccess }>(
      `/api/teams/${teamId}/digital-employees/dispatch-access`,
      { method: 'PUT', body: JSON.stringify({ devboxId, taskIds }) },
    )).access,
  setOrchestratorDispatchChat: async (teamId: number, chatId: string, enabled: boolean) =>
    (await api<ApiEnvelope & { chat: { chatId: string; enabled: boolean } }>(
      `/api/teams/${teamId}/digital-employees/dispatch-access`,
      { method: 'POST', body: JSON.stringify({ chatId, enabled }) },
    )).chat,
  list: async () => (await api<ApiEnvelope & { teams: TeamSummary[] }>('/api/teams')).teams,
  detail: async (teamId: number) =>
    (await api<ApiEnvelope & { detail: TeamDetail }>(`/api/teams/${teamId}`)).detail,
  create: async (body: { name: string; description?: string }) =>
    (
      await api<ApiEnvelope & { team: TeamSummary }>('/api/teams', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).team,
  update: async (teamId: number, body: { name?: string; description?: string | null }) =>
    (
      await api<ApiEnvelope & { team: TeamSummary }>(`/api/teams/${teamId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
    ).team,
  archive: (teamId: number) => api<ApiEnvelope>(`/api/teams/${teamId}/archive`, { method: 'POST' }),
  listRequirements: async (teamId: number, signal?: AbortSignal) =>
    (await api<ApiEnvelope & { requirements: RequirementSummary[] }>(`/api/teams/${teamId}/requirements`, { signal }))
      .requirements,
  createRequirement: async (
    teamId: number,
    body: { name: string; description?: string; associationValues?: Record<string, string> },
  ) =>
    (
      await api<ApiEnvelope & { requirement: RequirementSummary }>(`/api/teams/${teamId}/requirements`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).requirement,
  createRequirementFromMeego: async (teamId: number, url: string) =>
    (
      await api<ApiEnvelope & { requirement: RequirementSummary }>(`/api/teams/${teamId}/requirements/meego`, {
        method: 'POST',
        body: JSON.stringify({ url }),
      })
    ).requirement,
  lookupRequirementFromMeego: async (teamId: number, url: string) =>
    await api<ApiEnvelope & ({ exists: true; requirement: RequirementSummary } | { exists: false; preview: { name: string } })>(
      `/api/teams/${teamId}/requirements/meego/lookup`,
      { method: 'POST', body: JSON.stringify({ url }) },
    ),
  updateRequirement: async (
    teamId: number,
    requirementId: number,
    body: { name: string; description?: string | null; associationValues?: Record<string, string> },
  ) => (
    await api<ApiEnvelope & { requirement: RequirementSummary }>(
      `/api/teams/${teamId}/requirements/${requirementId}`,
      { method: 'PUT', body: JSON.stringify(body) },
    )
  ).requirement,
  deleteRequirement: (teamId: number, requirementId: number) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/requirements/${requirementId}`, { method: 'DELETE' }),
  listRepositoryTemplates: async (teamId: number) =>
    (
      await api<ApiEnvelope & { templates: RepositoryTemplate[] }>(
        `/api/teams/${teamId}/repository-templates`,
      )
    ).templates,
  createRepositoryTemplate: async (teamId: number, body: RepositoryTemplateInput) =>
    (
      await api<ApiEnvelope & { template: RepositoryTemplate }>(
        `/api/teams/${teamId}/repository-templates`,
        { method: 'POST', body: JSON.stringify(body) },
      )
    ).template,
  updateRepositoryTemplateRepos: async (
    teamId: number,
    templateId: number,
    body: RepositoryTemplateRepoInput,
  ) =>
    (
      await api<ApiEnvelope & { template: RepositoryTemplate }>(
        `/api/teams/${teamId}/repository-templates/${templateId}`,
        { method: 'PUT', body: JSON.stringify(body) },
      )
    ).template,
  deleteRepositoryTemplate: (teamId: number, templateId: number) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/repository-templates/${templateId}`, { method: 'DELETE' }),
  listScripts: async (teamId: number) =>
    (await api<ApiEnvelope & { scripts: TeamScript[] }>(`/api/teams/${teamId}/scripts`)).scripts,
  createScript: async (teamId: number, body: TeamScriptInput) =>
    (
      await api<ApiEnvelope & { script: TeamScript }>(`/api/teams/${teamId}/scripts`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).script,
  updateScript: async (teamId: number, scriptId: number, body: TeamScriptInput) =>
    (
      await api<ApiEnvelope & { script: TeamScript }>(`/api/teams/${teamId}/scripts/${scriptId}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      })
    ).script,
  deleteScript: (teamId: number, scriptId: number) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/scripts/${scriptId}`, { method: 'DELETE' }),
  getCollaborationConfig: async (teamId: number) =>
    (
      await api<ApiEnvelope & { config: TeamCollaborationConfig }>(
        `/api/teams/${teamId}/collaboration-config`,
      )
    ).config,
  updateCollaborationConfig: async (
    teamId: number,
    systemPrompt: string,
    injectSystemPrompt: boolean,
    requirementAssociationFields: RequirementAssociationField[],
  ) =>
    (
      await api<ApiEnvelope & { config: TeamCollaborationConfig }>(
        `/api/teams/${teamId}/collaboration-config`,
        { method: 'PUT', body: JSON.stringify({ systemPrompt, injectSystemPrompt, requirementAssociationFields }) },
      )
    ).config,
  exportTeamConfig: async (teamId: number, modules: TeamConfigImportModule[]) =>
    (await api<ApiEnvelope & { url: string }>(`/api/teams/${teamId}/config-export`, { method: 'POST', body: JSON.stringify({ modules }) })).url,
  resolveTeamConfigShare: async (token: string) =>
    (await api<ApiEnvelope & { share: TeamConfigShare }>(`/api/team-config-share?token=${encodeURIComponent(token)}`)).share,
  previewTeamConfigImport: async (targetTeamId: number, sourceTeamId: number, options: TeamConfigImportOptions = {}) =>
    (
      await api<ApiEnvelope & { preview: TeamConfigImportPreview }>(
        `/api/teams/${targetTeamId}/config-import-preview?${new URLSearchParams({ sourceTeamId: String(sourceTeamId), ...(options.modules ? { modules: options.modules.join(',') } : {}), ...(options.shareToken ? { shareToken: options.shareToken } : {}) })}`,
      )
    ).preview,
  importTeamConfig: async (targetTeamId: number, sourceTeamId: number, options: TeamConfigImportOptions = {}) =>
    (
      await api<ApiEnvelope & { result: TeamConfigImportResult }>(
        `/api/teams/${targetTeamId}/config-import`,
        { method: 'POST', body: JSON.stringify({ sourceTeamId, ...options }) },
      )
    ).result,
  listRepositories: async (teamId: number) =>
    (await api<ApiEnvelope & { repositories: TeamRepository[] }>(`/api/teams/${teamId}/repositories`))
      .repositories,
  createRepository: async (teamId: number, body: TeamRepositoryInput) =>
    (
      await api<ApiEnvelope & { repository: TeamRepository }>(`/api/teams/${teamId}/repositories`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).repository,
  deleteRepository: (teamId: number, repositoryId: number) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/repositories/${repositoryId}`, { method: 'DELETE' }),
  updateRepositoryConfig: async (teamId: number, repositoryId: number, body: TeamRepositoryConfigInput) =>
    (
      await api<ApiEnvelope & { repository: TeamRepository }>(
        `/api/teams/${teamId}/repositories/${repositoryId}`,
        { method: 'PUT', body: JSON.stringify(body) },
      )
    ).repository,
  listRequirementTasks: async <IncludeOrca extends boolean = false>(teamId: number, requirementId: number, includeOrca?: IncludeOrca) =>
    (
      await api<ApiEnvelope & { tasks: IncludeOrca extends true ? RequirementViewTask[] : RequirementTaskSummary[] }>(
        `/api/teams/${teamId}/requirements/${requirementId}/tasks${includeOrca ? '?includeOrca=1' : ''}`,
      )
    ).tasks,
  addMembers: (teamId: number, userIds: string[], role: TeamRole) =>
    api<ApiEnvelope & { added: string[] }>(`/api/teams/${teamId}/members`, {
      method: 'POST',
      body: JSON.stringify({ userIds, role }),
    }),
  setRole: (teamId: number, userId: string, role: TeamRole) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/members/${encodeURIComponent(userId)}/role`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    }),
  removeMember: (teamId: number, userId: string) =>
    api<ApiEnvelope>(`/api/teams/${teamId}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  searchUsers: async (query: string) =>
    (
      await api<ApiEnvelope & { users: TeamUserOption[] }>(
        `/api/users/search?q=${encodeURIComponent(query)}`,
      )
    ).users,
};
