import { DEFAULT_AGENT_PROVIDER, type ChatProvider } from '../../module/tasks/providers';
import { FileOutlined, FolderOutlined } from '@ant-design/icons';
import type { DataNode } from 'antd/es/tree';
import { agentAssetFiles, type AgentAssetFile } from './agentAssets';
import type { AgentBoundWorkspace, AgentDevboxGrant, AgentRepositoryTemplate } from '../../module/agent-configs/types';

export interface AgentSkillFile extends AgentAssetFile {}

export interface UserAgentConfig {
  id: number;
  name: string;
  description?: string;
  agentsMd: string;
  skills: AgentSkillFile[];
  files?: AgentAssetFile[];
  createdAt: string;
  updatedAt: string;
  sourceName: string | null;
  readonly: boolean;
  defaultProvider?: ChatProvider;
  scope?: 'personal' | 'team';
  teamId?: number;
  version?: string;
  revision?: number;
  createdBy?: string;
  updatedBy?: string;
  repositoryTemplate?: AgentRepositoryTemplate | null;
  agentOnlyDevboxes?: AgentDevboxGrant[];
  devboxIds?: string[];
  boundWorkspace?: AgentBoundWorkspace | null;
}

export interface Draft {
  description?: string;
  defaultProvider: ChatProvider;
  agentsMd: string;
  files: AgentAssetFile[];
  repositoryTemplate?: AgentRepositoryTemplate | null;
  devboxIds?: string[];
  boundWorkspace?: AgentBoundWorkspace | null;
}

export function cloneDraft(agent: UserAgentConfig): Draft {
  return { description: agent.description, defaultProvider: agent.defaultProvider ?? DEFAULT_AGENT_PROVIDER, agentsMd: agent.agentsMd,
    files: agentAssetFiles(agent).map((file) => ({ ...file })), repositoryTemplate: agent.repositoryTemplate, devboxIds: agent.devboxIds,
    boundWorkspace: agent.boundWorkspace };
}

export function skillKey(path: string): string {
  return path;
}

export function skillPathConflict(paths: string[], candidate: string): string | null {
  return paths.find((path) => path.startsWith(`${candidate}/`) || candidate.startsWith(`${path}/`)) ?? null;
}

export function isFormValidationError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'errorFields' in error);
}

export function buildSkillTree(files: AgentSkillFile[]): DataNode[] {
  interface MutableNode extends DataNode { children?: MutableNode[] }
  const root: MutableNode[] = [];
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    const segments = file.path.split('/');
    let nodes = root;
    segments.forEach((segment, index) => {
      const path = segments.slice(0, index + 1).join('/');
      const isFile = index === segments.length - 1;
      let node = nodes.find((candidate) => candidate.key === skillKey(path));
      if (!node) {
        node = {
          key: skillKey(path),
          title: segment,
          icon: isFile ? <FileOutlined /> : <FolderOutlined />,
          isLeaf: isFile,
          children: isFile ? undefined : [],
        };
        nodes.push(node);
      }
      if (!isFile) nodes = node.children ?? [];
    });
  }
  return root;
}

export function displayTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}
