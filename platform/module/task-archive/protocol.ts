import type { TaskRepoSpec } from '../tasks/registry';

type ArchiveRepo = { name: string; targetPath: string };

export function archiveRepos(repos: TaskRepoSpec[]): ArchiveRepo[] {
  const names = new Set<string>(), paths = new Set<string>();
  return repos.map((repo) => {
    const targetPath = (repo.targetPath ?? repo.name).trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!repo.name || /[\\/\0]/.test(repo.name) || repo.name === '.' || repo.name === '..'
      || !targetPath || /^[\/]/.test(targetPath) || /[\\\0]/.test(targetPath)
      || targetPath.split('/').some((part) => !part || part === '.' || part === '..')
      || names.has(repo.name) || paths.has(targetPath)) {
      throw new Error('任务仓库名称或路径无效，无法归档');
    }
    names.add(repo.name); paths.add(targetPath);
    return { name: repo.name, targetPath };
  });
}

export function taskArchivePayload(taskId: string, repos: ArchiveRepo[], capability: unknown): {
  taskId: string; expectedRepos?: ArchiveRepo[];
} {
  const supported = (capability as { taskArchiveRepos?: unknown } | null)?.taskArchiveRepos === 1;
  if (supported) return { taskId, expectedRepos: repos };
  if (repos.length === 0) throw new Error('开发机 Agent 尚不支持无仓库任务归档，请更新 weacon-agent 后重试');
  return { taskId };
}

export function validArchiveCommits(value: unknown, expected: ArchiveRepo[]): value is Array<ArchiveRepo & { commit: string }> {
  if (!Array.isArray(value) || value.length !== expected.length) return false;
  const targets = new Map(expected.map((repo) => [repo.name, repo.targetPath]));
  const seen = new Set<string>();
  return value.every((item: unknown) => {
    const repo = item as Partial<ArchiveRepo & { commit: string }> | null;
    if (!repo || typeof repo.name !== 'string' || seen.has(repo.name)
      || !targets.has(repo.name) || repo.targetPath !== targets.get(repo.name)
      || typeof repo.commit !== 'string' || !/^[0-9a-f]{40,64}$/i.test(repo.commit)) return false;
    seen.add(repo.name);
    return true;
  });
}
