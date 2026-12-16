export class TeamError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    readonly missingFields?: string[],
  ) {
    super(message);
    this.name = 'TeamError';
  }
}

export const teamErrors = {
  notFound: () => new TeamError('团队不存在', 404, 'TEAM_NOT_FOUND'),
  notMember: () => new TeamError('无权访问该团队', 403, 'NOT_TEAM_MEMBER'),
  notAdmin: () => new TeamError('需要团队管理员权限', 403, 'NOT_TEAM_ADMIN'),
  archived: () => new TeamError('团队已归档', 409, 'TEAM_ARCHIVED'),
  invalidName: () => new TeamError('团队名称需为 1-128 字符', 400, 'INVALID_TEAM_NAME'),
  invalidDescription: () => new TeamError('团队描述不能超过 512 字符', 400, 'INVALID_TEAM_DESCRIPTION'),
  invalidRequirementName: () => new TeamError('需求名称需为 1-128 字符', 400, 'INVALID_REQUIREMENT_NAME'),
  invalidRequirementDescription: () =>
    new TeamError('需求描述不能超过 2000 字符', 400, 'INVALID_REQUIREMENT_DESCRIPTION'),
  requirementReadOnly: () => new TeamError('团队观察者只能查看需求', 403, 'REQUIREMENT_READ_ONLY'),
  invalidRole: () => new TeamError('角色非法（admin/member/observer）', 400, 'INVALID_TEAM_ROLE'),
  noUsers: () => new TeamError('未提供有效用户', 400, 'NO_USERS'),
  usersNotFound: (ids: string[]) => new TeamError(`未找到用户：${ids.join(', ')}`, 400, 'USERS_NOT_FOUND'),
  targetNotMember: () => new TeamError('目标用户不是团队成员', 400, 'TARGET_NOT_MEMBER'),
  lastAdmin: () => new TeamError('团队至少需要一名管理员，请先转移管理员', 409, 'LAST_TEAM_ADMIN'),
  lastMember: () => new TeamError('团队仅剩此成员，请改用归档', 409, 'LAST_TEAM_MEMBER'),
};
