import 'server-only';
import { getTaskForViewer } from '../tasks/registry';
import type { SessionIdentity } from '../auth';
import { requireDevboxUse } from './access';
import { dispatchAction, getAgent } from './registry';

export interface GitChangedFile {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  authoredAt: string;
  subject: string;
}

export interface GitRepositorySummary {
  name: string;
  workspacePath?: string;
  branch: string;
  ahead: number | null;
  behind: number | null;
  remoteSynced: boolean | null;
  remoteSyncing: boolean;
  files: GitChangedFile[];
  truncated?: boolean;
}

export interface GitRepositoryError {
  name: string;
  error: string;
}

interface GitRepositoryBatch<T> {
  repositories: T[];
  repositoryErrors?: GitRepositoryError[];
}

type GitAccess = string | SessionIdentity | { taskViewer: SessionIdentity };

async function ownedGitDispatch(access: GitAccess, agentId: string, payload: Record<string, unknown>) {
  if (typeof access === 'object' && 'taskViewer' in access) {
    const task = await getTaskForViewer(access.taskViewer.ssoId, String(payload.taskId));
    if (!task || task.agent_id !== agentId) throw new Error('任务不存在');
    if (Array.isArray(payload.repos) && payload.repos.some((repo) => !task.repos.some((item) => item.name === repo))) throw new Error('仓库不属于当前任务');
    if (payload.repo && !task.repos.some((item) => item.name === payload.repo)) throw new Error('仓库不属于当前任务');
    payload = { ...payload, refreshRemote: false };
  } else if (typeof access === 'string') {
    const agent = await getAgent(agentId);
    if (!agent || agent.owner_sso_id !== access) throw new Error('DevBox 不存在');
  } else {
    await requireDevboxUse(agentId, access);
  }
  const dispatch = await dispatchAction(agentId, { type: 'task-git', payload });
  const body = (dispatch.body ?? {}) as { ok?: boolean; result?: unknown; error?: string };
  if (!dispatch.ok || body.ok !== true || !body.result) {
    throw new Error(body.error ?? `task-git failed (status ${dispatch.status})`);
  }
  return body.result;
}

export async function queryTaskGit(
  access: GitAccess,
  agentId: string,
  taskId: string,
  repos: string[],
  refreshRemote = true,
): Promise<GitRepositoryBatch<GitRepositorySummary>> {
  return ownedGitDispatch(access, agentId, { operation: 'summary', taskId, repos, refreshRemote }) as Promise<GitRepositoryBatch<GitRepositorySummary>>;
}

export async function queryTaskGitStatus(
  access: GitAccess,
  agentId: string,
  taskId: string,
  repos: string[],
): Promise<GitRepositoryBatch<Pick<GitRepositorySummary, 'name' | 'files'>>> {
  return ownedGitDispatch(access, agentId, { operation: 'status', taskId, repos }) as Promise<GitRepositoryBatch<Pick<GitRepositorySummary, 'name' | 'files'>>>;
}

export async function queryTaskGitRemoteStatus(
  access: GitAccess,
  agentId: string,
  taskId: string,
  repos: string[],
): Promise<GitRepositoryBatch<Pick<GitRepositorySummary, 'name' | 'remoteSynced' | 'remoteSyncing'>>> {
  return ownedGitDispatch(access, agentId, { operation: 'remote-status', taskId, repos }) as Promise<GitRepositoryBatch<Pick<GitRepositorySummary, 'name' | 'remoteSynced' | 'remoteSyncing'>>>;
}

export async function queryTaskGitCommits(
  access: GitAccess,
  agentId: string,
  taskId: string,
  repo: string,
  limit = 10,
): Promise<{ repo: string; commits: GitCommit[] }> {
  return ownedGitDispatch(access, agentId, { operation: 'commits', taskId, repo, limit }) as Promise<{
    repo: string;
    commits: GitCommit[];
  }>;
}

export async function queryTaskGitDiff(
  access: GitAccess,
  agentId: string,
  taskId: string,
  repo: string,
  path: string,
): Promise<{ repo: string; path: string; diff: string; truncated: boolean }> {
  return ownedGitDispatch(access, agentId, { operation: 'diff', taskId, repo, path }) as Promise<{ repo: string; path: string; diff: string; truncated: boolean }>;
}
