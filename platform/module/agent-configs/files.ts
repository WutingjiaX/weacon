import 'server-only';

import { createHash } from 'node:crypto';
import { agentAssetFiles, hasExtendedAssets, legacySkillFiles, validateAssetBundle, type AgentAssetFile } from '../../app/lib/agentAssets';

export interface AgentSkillFile extends AgentAssetFile {}

interface UserAgentConfigRow {
  id: number;
  owner_sso_id: string;
  name: string;
  agents_md: string;
  skills: string | AgentSkillFile[];
  created_at: string | Date;
  updated_at: string | Date;
  source_name?: string | null;
  readonly_config?: number | boolean;
}

export interface UserAgentConfig {
  id: number;
  name: string;
  agentsMd: string;
  skills: AgentSkillFile[];
  files?: AgentAssetFile[];
  createdAt: string;
  updatedAt: string;
  sourceName: string | null;
  readonly: boolean;
  scope: 'personal' | 'team';
  version: string;
}

export class UserAgentConfigError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'INVALID_AGENT_CONFIG') {
    super(message);
  }
}

function iso(value: string | Date): string {
  return new Date(value).toISOString();
}

export function parseStoredAgentFiles(value: unknown): { skills: AgentSkillFile[]; files?: AgentAssetFile[] } {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (Array.isArray(parsed)) {
    const skills = parsed as AgentSkillFile[];
    return { skills };
  }
  if (parsed && typeof parsed === 'object' && (parsed as { format?: unknown }).format === 2) {
    const files = validateAssetBundle('', (parsed as { files?: unknown }).files).files;
    return { files, skills: [] };
  }
  throw new UserAgentConfigError('Agent 文件存储格式无效');
}
export function serializeAgentFiles(value: { skills: AgentSkillFile[]; files?: AgentAssetFile[] }): string {
  const files = agentAssetFiles(value);
  return JSON.stringify(hasExtendedAssets(files) ? { format: 2, files } : legacySkillFiles(files));
}
export { agentAssetFiles, hasExtendedAssets };

export function publicConfig(row: UserAgentConfigRow): UserAgentConfig {
  const config = {
    id: Number(row.id),
    name: row.name,
    agentsMd: row.agents_md,
    ...parseStoredAgentFiles(row.skills),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    sourceName: row.source_name ?? null,
    readonly: Boolean(row.readonly_config),
  };
  return { ...config, scope: 'personal', version: personalConfigVersion(config) };
}

export function personalConfigVersion(config: Pick<UserAgentConfig, 'id' | 'name' | 'agentsMd' | 'skills' | 'files' | 'updatedAt'>): string {
  const skills = hasExtendedAssets(agentAssetFiles(config)) ? serializeAgentFiles(config) : [...config.skills].sort((a, b) => a.path.localeCompare(b.path));
  return createHash('sha256').update(JSON.stringify([config.id, config.name, config.agentsMd, skills, config.updatedAt])).digest('hex');
}

export function validateAgentName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new UserAgentConfigError('Agent 名称不能为空');
  if (name.length > 64) throw new UserAgentConfigError('Agent 名称不能超过 64 个字符');
  return name;
}

export function validateAgentFiles(agentsMdValue: unknown, skillsValue: unknown, filesValue?: unknown): { agentsMd: string; skills: AgentSkillFile[]; files: AgentAssetFile[] } {
  try {
    if (filesValue === undefined && !Array.isArray(skillsValue)) throw new Error('skills 必须是文件数组');
    return validateAssetBundle(agentsMdValue, filesValue === undefined ? agentAssetFiles({ skills: skillsValue as AgentSkillFile[] }) : filesValue);
  } catch (error) { throw new UserAgentConfigError(error instanceof Error ? error.message : 'Agent 文件格式无效'); }
}
