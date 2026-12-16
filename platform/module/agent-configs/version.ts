import { UserAgentConfigError } from './files';
export { personalConfigVersion } from './files';

export function assertConfigVersion(current: { version: string; updatedAt: string; unifiedVersion?: string }, input: { expectedVersion?: unknown; expectedUpdatedAt?: unknown }): void {
  if (typeof input.expectedVersion === 'string' && input.expectedVersion.startsWith('agent:')) {
    if (input.expectedVersion !== current.unifiedVersion) throw new UserAgentConfigError('Agent 配置已变更，请重新读取后提交', 409, 'CONFIG_CHANGED');
    return;
  }
  const matches = input.expectedVersion !== undefined || current.version.startsWith('team:')
    ? typeof input.expectedVersion === 'string' && current.version === input.expectedVersion
    : typeof input.expectedUpdatedAt === 'string' && current.updatedAt === input.expectedUpdatedAt;
  if (!matches) throw new UserAgentConfigError('Agent 配置已变更或缺少基线版本，请重新读取后提交', 409, 'CONFIG_CHANGED');
}
export function positiveConfigId(value: unknown, field = 'id'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new UserAgentConfigError(`${field} 必须是正整数`);
  }
  return value;
}
