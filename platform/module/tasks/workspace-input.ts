import { TeamError } from '../teams/errors';
import type { TaskRepoSpec } from './registry';

type Fields = Record<string, unknown>;
function invalid(message: string): never {
  throw new TeamError(message, 400, 'INVALID_WORKSPACE_REQUEST');
}

function positive(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) invalid(`需要有效的 ${key}`);
  return value;
}

function text(value: unknown, key: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || [...value.trim()].length > max) {
    invalid(`${key} 需要 1–${max} 个字符`);
  }
  return value.trim();
}

function fields(value: unknown, allowed: string[]): asserts value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) {
    invalid('请求格式无效或包含未知字段');
  }
}

function repositories(value: unknown): TaskRepoSpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid('repos 必须是数组');
  const names = new Set<string>(), paths = new Set<string>();
  return value.map(repo => {
    fields(repo, ['name', 'branch', 'targetPath']);
    const name = text(repo.name, '仓库名', 255);
    const branch = text(repo.branch, '基准分支', 1024);
    const target = repo.targetPath === undefined ? name : text(repo.targetPath, '工作目录', 4096);
    const path = target.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (/[\\/]/.test(name) || name === '.' || name === '..' || names.has(name)
      || path.split('/').some(part => !part || part === '.' || part === '..') || paths.has(path)) {
      invalid('仓库名称和工作目录必须有效且不能重复');
    }
    names.add(name);
    paths.add(path);
    return { name, branch, targetPath: './' + path };
  });
}

function associations(value: unknown) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(v => typeof v !== 'string')) {
    invalid('需求关联字段必须是字符串键值对');
  }
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>;
}

function directFields(name: unknown, description: unknown, values: unknown) {
  return {
    name: name === undefined ? undefined : text(name, '需求名称', 128),
    description: description === undefined ? undefined : text(description, '需求描述', 2000),
    associationValues: associations(values),
  };
}

export function parseWorkspaceInput(sourceId: string, input: Fields) {
  const { operation } = input;
  const teamId = input.teamId === undefined && operation === 'task-create' ? undefined : positive(input.teamId, 'teamId');
  if (operation === 'requirement-list') {
    fields(input, ['operation', 'teamId']);
    return { operation, teamId: teamId! } as const;
  }
  if (typeof input.requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(input.requestId)) {
    invalid('requestId 必须是 UUID');
  }
  const requestId = input.requestId.toLowerCase();
  const common = ['operation', 'requestId', 'teamId'];
  const requirementId = input.requirementId === undefined ? undefined : positive(input.requirementId, 'requirementId');
  const meegoUrl = input.meegoUrl === undefined ? undefined : text(input.meegoUrl, 'Meego 链接', 4096);
  // Separate operations prevent a pre-085 Platform from looking up the URL via the plugin.
  if (operation === 'requirement-create-from-url' || operation === 'requirement-link-url') {
    const attach = operation === 'requirement-link-url';
    fields(input, [...common, 'meegoUrl', ...(attach ? ['requirementId'] : ['name', 'description', 'associationValues'])]);
    if (!meegoUrl || (attach && !requirementId)) invalid('请提供 Meego 链接，补关联时需指定需求 ID');
    return { operation, requestId, teamId: teamId!, requirementId, meegoUrl,
      manual: directFields(input.name, input.description, input.associationValues) } as const;
  }
  if (operation === 'requirement-link-meego' || (operation === 'requirement-create' && meegoUrl)) {
    fields(input, [...common, 'meegoUrl', ...(operation === 'requirement-link-meego' ? ['requirementId'] : [])]);
    if (!meegoUrl || (operation === 'requirement-link-meego' && !requirementId)) invalid('关联需要需求 ID 和 Meego 链接');
    return { operation, requestId, teamId: teamId!, requirementId, meegoUrl } as const;
  }
  const directTask = operation === 'task-create-from-url';
  const description = input.description === undefined ? undefined : text(input.description, '描述', operation === 'task-create' || directTask ? 16000 : 2000);
  if (operation === 'requirement-create') {
    fields(input, [...common, 'name', 'description', 'associationValues']);
    return { operation, requestId, teamId: teamId!, name: text(input.name, '需求名称', 128), description,
      associationValues: associations(input.associationValues) } as const;
  }
  if (operation !== 'task-create' && !directTask) invalid('不支持的工作区操作');
  fields(input, [...common, 'devboxId', 'name', 'description', 'featureId', 'repos', 'meegoUrl',
    ...(directTask ? ['requirementName', 'requirementDescription', 'associationValues'] : ['requirementId'])]);
  if (directTask && !meegoUrl) invalid('请提供 Meego 链接');
  if ((requirementId || meegoUrl) && !teamId) invalid('关联需求需要 teamId');
  if (requirementId && meegoUrl) invalid('请选择已有需求 ID 或 Meego 链接');
  const devboxId = input.devboxId === undefined ? sourceId : text(input.devboxId, 'DevBox ID', 64);
  if (!/^[a-zA-Z0-9_-]+$/.test(devboxId)) invalid('DevBox ID 无效');
  return { operation: 'task-create', requestId, teamId, devboxId, requirementId, meegoUrl, description,
    manual: directTask ? directFields(input.requirementName, input.requirementDescription, input.associationValues) : undefined,
    name: text(input.name, 'Task 名称', 255), repos: repositories(input.repos),
    featureId: input.featureId === undefined ? undefined : text(input.featureId, '分支名', 128) } as const;
}
